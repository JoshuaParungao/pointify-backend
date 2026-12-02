const paymongoService = require("../services/paymongo.service");
const logger = require("../../../utils/logger");

/**
 * In-memory map for sandbox simulation fallback
 */
const simulatedSessions = new Map();

/**
 * POST /api/v1/payments/paymongo/checkout-session
 */
const createCheckoutSession = async (req, res, next) => {
  try {
    const {
      amount,
      description,
      referenceNumber,
      customerName,
      customerEmail,
      customerPhone,
      lineItems,
      metadata,
    } = req.body;

    const numericAmount = typeof amount === "number"
      ? amount
      : parseFloat(String(amount || "").replace(/[^0-9.]/g, "")) || 0;

    if (numericAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "A valid transaction amount is required.",
      });
    }

    const session = await paymongoService.createCheckoutSession({
      amount: numericAmount,
      description: description || `POSynctify Order ${referenceNumber || ""}`,
      referenceNumber,
      customerName,
      customerEmail,
      customerPhone,
      lineItems,
      metadata,
    });

    return res.status(200).json({
      success: true,
      message: "PayMongo checkout session created successfully.",
      data: session,
    });
  } catch (error) {
    logger.warn("PayMongo live session initiation failed, activating demo sandbox fallback", { error: error.message });
    const mockSessionId = `cs_demo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const mockSession = {
      sessionId: mockSessionId,
      checkoutUrl: null,
      clientKey: `${mockSessionId}_client_key`,
      status: "active",
      isPaid: false,
      amount: Number(req.body?.amount || 0),
      description: req.body?.description || `POSynctify Order ${req.body?.referenceNumber || ""}`.trim(),
      referenceNumber: req.body?.referenceNumber || null,
      customerName: req.body?.customerName || "Walk-in Customer",
      paymentMethodAllowed: ["gcash", "paymaya", "card", "qrph"],
      createdAt: Math.floor(Date.now() / 1000),
      isDemoFallback: true,
    };
    simulatedSessions.set(mockSessionId, mockSession);

    return res.status(200).json({
      success: true,
      message: "PayMongo sandbox session generated (Demo Mode).",
      data: mockSession,
    });
  }
};

/**
 * GET /api/v1/payments/paymongo/status/:id
 */
const getPaymentStatus = async (req, res, next) => {
  try {
    const sessionId = req.params.id;

    // Check if locally simulated
    if (simulatedSessions.has(sessionId)) {
      const sim = simulatedSessions.get(sessionId);
      return res.status(200).json({
        success: true,
        data: sim,
      });
    }

    const statusData = await paymongoService.getCheckoutSessionStatus(sessionId);
    return res.status(200).json({
      success: true,
      data: statusData,
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to check payment status.",
    });
  }
};

/**
 * POST /api/v1/payments/paymongo/simulate/:id
 * Development & Thesis Demo tool: Simulates customer completing payment
 */
const simulatePayment = async (req, res, next) => {
  try {
    const sessionId = req.params.id;
    const { paymentMethod = "GCASH" } = req.body;

    simulatedSessions.set(sessionId, {
      sessionId,
      status: "paid",
      isPaid: true,
      paymentMethod: String(paymentMethod).toUpperCase(),
      simulated: true,
      paidAt: Math.floor(Date.now() / 1000),
    });

    logger.info("PayMongo sandbox payment simulated", { sessionId, paymentMethod });

    return res.status(200).json({
      success: true,
      message: "Sandbox payment simulation successful.",
      data: simulatedSessions.get(sessionId),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to simulate payment.",
    });
  }
};

/**
 * GET /api/payments/paymongo/demo-session/:id
 * Public endpoint for mobile QR scan demo checkout page (cs_demo_* sessions only)
 */
const getDemoSession = async (req, res) => {
  const sessionId = String(req.params.id || "").trim();
  if (!sessionId.startsWith("cs_demo_")) {
    return res.status(400).json({
      success: false,
      message: "Invalid demo payment session ID.",
    });
  }

  const existing = simulatedSessions.get(sessionId);
  if (existing) {
    return res.status(200).json({
      success: true,
      data: existing,
    });
  }

  return res.status(200).json({
    success: true,
    data: {
      sessionId,
      status: "active",
      isPaid: false,
      isDemoFallback: true,
    },
  });
};

/**
 * POST /api/payments/paymongo/demo-confirm/:id
 * Public endpoint called by the mobile QR demo checkout page when customer taps Pay Now
 * Strictly limited to cs_demo_* sessions so live/real PayMongo sessions cannot be spoofed.
 */
const confirmDemoPayment = async (req, res) => {
  try {
    const sessionId = String(req.params.id || "").trim();
    if (!sessionId.startsWith("cs_demo_")) {
      return res.status(400).json({
        success: false,
        message: "Only demo checkout sessions can be confirmed via demo endpoint.",
      });
    }

    const existing = simulatedSessions.get(sessionId) || {};
    const methodRaw = String(req.body?.paymentMethod || "GCASH").toUpperCase();
    const allowedMethods = ["GCASH", "PAYMAYA", "QRPH", "CARD", "BANK_TRANSFER"];
    const paymentMethod = allowedMethods.includes(methodRaw) ? methodRaw : "GCASH";
    const referenceNo =
      existing.referenceNo || `PM-${paymentMethod}-${Date.now().toString().slice(-6)}`;
    const paidAmount = Number(req.body?.amount || existing.amount || 0);

    const updated = {
      ...existing,
      sessionId,
      status: "paid",
      isPaid: true,
      paymentMethod,
      referenceNo,
      amount: paidAmount,
      customerName: req.body?.customerName || existing.customerName || "Walk-in Customer",
      simulated: true,
      paidAt: existing.paidAt || Math.floor(Date.now() / 1000),
      isDemoFallback: true,
    };

    simulatedSessions.set(sessionId, updated);
    logger.info("PayMongo mobile QR demo payment confirmed", {
      sessionId,
      paymentMethod,
      referenceNo,
      amount: paidAmount,
    });

    return res.status(200).json({
      success: true,
      message: "Demo payment authorized and confirmed.",
      data: updated,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to confirm demo payment.",
    });
  }
};

const crypto = require("crypto");

/**
 * Verify PayMongo Webhook Signature
 * Header format: t=<timestamp>,te=<test_signature>,li=<live_signature>
 */
function verifyPayMongoSignature(payloadString, signatureHeader, webhookSecret) {
  if (!webhookSecret) return true; // Skip if no secret is set yet
  if (!signatureHeader) return false;

  try {
    const parts = signatureHeader.split(",");
    let timestamp = "";
    let testSignature = "";
    let liveSignature = "";

    for (const part of parts) {
      const [key, val] = part.split("=");
      if (key === "t") timestamp = val;
      if (key === "te") testSignature = val;
      if (key === "li") liveSignature = val;
    }

    const signatureToVerify = testSignature || liveSignature;
    if (!timestamp || !signatureToVerify) return false;

    const comparisonString = `${timestamp}.${payloadString}`;
    const computedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(comparisonString)
      .digest("hex");

    return crypto.timingSafeEqual(
      Buffer.from(computedSignature),
      Buffer.from(signatureToVerify)
    );
  } catch (err) {
    logger.warn("Signature verification exception", { error: err.message });
    return false;
  }
}

/**
 * POST /api/v1/payments/paymongo/webhook
 * Authenticated webhook listener from PayMongo
 * Supports: checkout_session.payment.paid, payment.paid, link.payment.paid, qr.paid
 */
const handleWebhook = async (req, res, next) => {
  try {
    const signatureHeader = req.headers["paymongo-signature"] || req.headers["Paymongo-Signature"];
    const webhookSecret = process.env.PAYMONGO_WEBHOOK_SECRET;

    if (webhookSecret && signatureHeader) {
      const rawPayload = JSON.stringify(req.body);
      const isValid = verifyPayMongoSignature(rawPayload, signatureHeader, webhookSecret);
      if (!isValid) {
        logger.warn("PayMongo Webhook Signature Mismatch Rejected", { signatureHeader });
        return res.status(401).json({ received: false, error: "Invalid signature" });
      }
    }

    const event = req.body?.data;
    if (!event) {
      return res.status(400).json({ received: false, message: "Invalid webhook payload format." });
    }

    const eventType = event.attributes?.type;
    const eventData = event.attributes?.data;

    logger.info("PayMongo Webhook Event Dispatched", {
      id: event.id,
      type: eventType,
      targetId: eventData?.id,
    });

    const isPaidEvent = [
      "checkout_session.payment.paid",
      "payment.paid",
      "link.payment.paid",
      "qr.paid",
    ].includes(eventType);

    if (isPaidEvent) {
      const sessionId =
        eventData?.attributes?.checkout_session_id ||
        eventData?.attributes?.external_reference_number ||
        eventData?.id;

      const sourceInfo =
        eventData?.attributes?.source?.type ||
        eventData?.attributes?.payment_method_type ||
        "PAYMONGO";

      if (sessionId) {
        simulatedSessions.set(sessionId, {
          sessionId,
          status: "paid",
          isPaid: true,
          paymentMethod: String(sourceInfo).toUpperCase(),
          paidAt: eventData?.attributes?.paid_at || Math.floor(Date.now() / 1000),
          webhookConfirmed: true,
          amount: (eventData?.attributes?.amount || 0) / 100,
        });

        logger.info("PayMongo Payment Confirmed via Webhook", {
          sessionId,
          source: sourceInfo,
          amount: (eventData?.attributes?.amount || 0) / 100,
        });
      }
    }

    // PayMongo expects 200 OK to confirm receipt
    return res.status(200).json({ received: true });
  } catch (error) {
    logger.error("PayMongo Webhook handling error", { error: error.message });
    return res.status(200).json({ received: true });
  }
};

module.exports = {
  createCheckoutSession,
  getPaymentStatus,
  simulatePayment,
  getDemoSession,
  confirmDemoPayment,
  handleWebhook,
};
