export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Route de test simple (pour vérifier que le Worker répond)
    if (request.method === "GET" && url.pathname === "/") {
      return jsonResponse({
        ok: true,
        message: "ACEPVP PayPal Worker OK",
        endpoint: "/paypal-webhook"
      });
    }

    // Endpoint webhook PayPal
    if (request.method === "POST" && url.pathname === "/paypal-webhook") {
      return handlePayPalWebhook(request, env);
    }

    return new Response("Not Found", { status: 404 });
  }
};

/* =========================================================
   Handler principal PayPal -> Discord
========================================================= */
async function handlePayPalWebhook(request, env) {
  if (!env.DISCORD_WEBHOOK_URL) {
    return jsonResponse(
      { ok: false, error: "Secret DISCORD_WEBHOOK_URL manquant dans le Worker." },
      500
    );
  }

  let payload;
  let rawBody = "";

  try {
    rawBody = await request.text();
    payload = JSON.parse(rawBody);
  } catch (err) {
    return jsonResponse({ ok: false, error: "Payload JSON invalide." }, 400);
  }

  // Infos générales PayPal
  const eventType = payload?.event_type || "UNKNOWN_EVENT";
  const webhookEventId = payload?.id || "N/A";
  const createTime = payload?.create_time || new Date().toISOString();

  // On filtre les événements utiles
  const allowedEvents = new Set([
    "PAYMENT.CAPTURE.COMPLETED",
    "PAYMENT.SALE.COMPLETED",
    "CHECKOUT.ORDER.APPROVED"
  ]);

  if (!allowedEvents.has(eventType)) {
    return jsonResponse({
      ok: true,
      ignored: true,
      reason: "Event non loggé",
      eventType
    });
  }

  // Extraction robuste des infos (selon le type d'event PayPal)
  const info = extractPayPalInfo(payload);

  // Message Discord
  const discordPayload = buildDiscordPayload({
    eventType,
    webhookEventId,
    createTime,
    ...info
  });

  try {
    const discordRes = await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(discordPayload)
    });

    const discordText = await discordRes.text();

    if (!discordRes.ok) {
      return jsonResponse(
        {
          ok: false,
          error: "Webhook Discord a répondu en erreur",
          status: discordRes.status,
          body: discordText
        },
        502
      );
    }

    return jsonResponse({
      ok: true,
      message: "Webhook PayPal reçu et log Discord envoyé",
      eventType,
      transactionId: info.transactionId || null
    });
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        error: "Erreur réseau vers Discord",
        details: String(err)
      },
      502
    );
  }
}

/* =========================================================
   Construire le message Discord
========================================================= */
function buildDiscordPayload(data) {
  const {
    eventType,
    webhookEventId,
    createTime,
    status,
    amount,
    currency,
    payerEmail,
    payerName,
    transactionId,
    orderId,
    invoiceId,
    customId
  } = data;

  const montant = amount && currency ? `${amount} ${currency}` : (amount || "Non disponible");
  const email = payerEmail || "Non disponible";
  const acheteur = payerName || "Client";
  const txId = transactionId || "N/A";
  const order = orderId || "N/A";
  const invoice = invoiceId || "N/A";
  const custom = customId || "N/A";
  const statut = status || "N/A";

  return {
    content: `🛒 Nouvel événement PayPal ACEPVP : **${eventType}**`,
    embeds: [
      {
        title: "Paiement PayPal reçu",
        description: "Webhook PayPal → Cloudflare Worker → Discord",
        color: 0x8e5cff, // violet
        fields: [
          { name: "Type d'événement", value: eventType, inline: false },
          { name: "Montant", value: montant, inline: true },
          { name: "Statut", value: statut, inline: true },
          { name: "Email PayPal", value: email, inline: false },
          { name: "Acheteur", value: acheteur, inline: true },
          { name: "Transaction ID", value: txId, inline: false },
          { name: "Order ID", value: order, inline: false },
          { name: "Invoice ID", value: invoice, inline: false },
          { name: "Custom ID", value: custom, inline: false },
          { name: "Webhook Event ID", value: webhookEventId, inline: false }
        ],
        footer: {
          text: "ACEPVP Boutique • Worker Cloudflare"
        },
        timestamp: createTime
      }
    ]
  };
}

/* =========================================================
   Extraction des infos depuis différents formats PayPal
========================================================= */
function extractPayPalInfo(payload) {
  const resource = payload?.resource || {};

  // Champs fréquents
  const amountObj =
    resource?.amount ||
    resource?.seller_receivable_breakdown?.gross_amount ||
    resource?.purchase_units?.[0]?.amount ||
    null;

  const amount = amountObj?.value || null;
  const currency = amountObj?.currency_code || amountObj?.currency || null;

  // Email du payeur (selon le type d'event)
  const payerEmail =
    resource?.payer?.email_address ||
    resource?.payer?.payer_info?.email ||
    resource?.payer_email ||
    null;

  // Nom payeur
  const payerName =
    joinName(
      resource?.payer?.name?.given_name,
      resource?.payer?.name?.surname
    ) ||
    resource?.payer?.payer_info?.first_name && resource?.payer?.payer_info?.last_name
      ? `${resource?.payer?.payer_info?.first_name || ""} ${resource?.payer?.payer_info?.last_name || ""}`.trim()
      : null;

  // IDs
  const transactionId =
    resource?.id ||
    resource?.sale_id ||
    null;

  const orderId =
    resource?.supplementary_data?.related_ids?.order_id ||
    resource?.purchase_units?.[0]?.reference_id ||
    null;

  const invoiceId =
    resource?.invoice_id ||
    resource?.supplementary_data?.related_ids?.invoice_id ||
    null;

  // custom_id parfois dispo sur certains flux
  const customId =
    resource?.custom_id ||
    resource?.purchase_units?.[0]?.custom_id ||
    null;

  const status =
    resource?.status ||
    payload?.summary ||
    null;

  return {
    amount,
    currency,
    payerEmail,
    payerName,
    transactionId,
    orderId,
    invoiceId,
    customId,
    status
  };
}

/* =========================================================
   Helpers
========================================================= */
function joinName(first, last) {
  const a = first || "";
  const b = last || "";
  const full = `${a} ${b}`.trim();
  return full || null;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}
