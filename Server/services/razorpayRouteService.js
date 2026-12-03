import axios from "axios";
import crypto from "crypto";
import Seller from "../models/Seller.js";
import Order from "../models/Order.js";
import { calculateSellerSettlement, isGstExempted } from "./settlementService.js";

const RAZORPAY_API_BASE = "https://api.razorpay.com";

const getAuthHeader = () => {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  const token = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  return `Basic ${token}`;
};

export const isRouteConfigured = () => {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!keyId || !keySecret || keyId.includes("dummy") || keySecret.includes("dummy")) {
    return false;
  }
  return process.env.RAZORPAY_ROUTE_ENABLED !== "false";
};

const rzpRequest = async (method, path, data = null) => {
  const config = {
    method,
    url: `${RAZORPAY_API_BASE}${path}`,
    headers: {
      Authorization: getAuthHeader(),
      "Content-Type": "application/json"
    },
    timeout: 15000
  };
  if (data) config.data = data;
  const response = await axios(config);
  return response.data;
};

const mapBusinessType = (rawType) => {
  const t = String(rawType || "").toLowerCase();
  if (t.includes("private")) return "private_limited";
  if (t.includes("public")) return "public_limited";
  if (t.includes("llp")) return "llp";
  if (t.includes("partner")) return "partnership";
  if (t.includes("trust")) return "trust";
  if (t.includes("society")) return "society";
  if (t.includes("ngo")) return "ngo";
  if (t.includes("individual") || t.includes("freelance")) return "individual";
  return "proprietorship";
};

const INDIAN_STATE_CODES = {
  "andhra pradesh": "AP", "ap": "AP",
  "arunachal pradesh": "AR", "ar": "AR",
  "assam": "AS", "as": "AS",
  "bihar": "BR", "br": "BR",
  "chhattisgarh": "CT", "cg": "CT", "ct": "CT",
  "goa": "GA", "ga": "GA",
  "gujarat": "GJ", "gj": "GJ",
  "haryana": "HR", "hr": "HR",
  "himachal pradesh": "HP", "hp": "HP",
  "jharkhand": "JH", "jh": "JH",
  "karnataka": "KA", "ka": "KA",
  "kerala": "KL", "kl": "KL",
  "madhya pradesh": "MP", "mp": "MP",
  "maharashtra": "MH", "mh": "MH",
  "manipur": "MN", "mn": "MN",
  "meghalaya": "ML", "ml": "ML",
  "mizoram": "MZ", "mz": "MZ",
  "nagaland": "NL", "nl": "NL",
  "odisha": "OR", "orissa": "OR", "or": "OR", "od": "OR",
  "punjab": "PB", "pb": "PB",
  "rajasthan": "RJ", "rj": "RJ",
  "sikkim": "SK", "sk": "SK",
  "tamil nadu": "TN", "tamilnadu": "TN", "tn": "TN",
  "telangana": "TG", "ts": "TG", "tg": "TG",
  "tripura": "TR", "tr": "TR",
  "uttar pradesh": "UP", "uttarpradesh": "UP", "up": "UP",
  "uttarakhand": "UT", "uttaranchal": "UT", "uk": "UT", "ut": "UT",
  "west bengal": "WB", "wb": "WB",
  "andaman and nicobar islands": "AN", "an": "AN",
  "chandigarh": "CH", "ch": "CH",
  "dadra and nagar haveli": "DN", "dn": "DN",
  "daman and diu": "DD", "dd": "DD",
  "delhi": "DL", "new delhi": "DL", "nct of delhi": "DL", "dl": "DL",
  "jammu and kashmir": "JK", "jk": "JK",
  "ladakh": "LA", "la": "LA",
  "lakshadweep": "LD", "ld": "LD",
  "puducherry": "PY", "pondicherry": "PY", "py": "PY"
};

const mapIndianStateCode = (rawState) => {
  const cleaned = String(rawState || "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!cleaned) return "UP";
  if (INDIAN_STATE_CODES[cleaned]) return INDIAN_STATE_CODES[cleaned];
  for (const [name, code] of Object.entries(INDIAN_STATE_CODES)) {
    if (cleaned.includes(name)) return code;
  }
  return cleaned.length === 2 ? cleaned.toUpperCase() : "UP";
};

const CODE_TO_FULL_STATE = {
  AP: "Andhra Pradesh", AR: "Arunachal Pradesh", AS: "Assam", BR: "Bihar",
  CT: "Chhattisgarh", GA: "Goa", GJ: "Gujarat", HR: "Haryana", HP: "Himachal Pradesh",
  JH: "Jharkhand", KA: "Karnataka", KL: "Kerala", MP: "Madhya Pradesh", MH: "Maharashtra",
  MN: "Manipur", ML: "Meghalaya", MZ: "Mizoram", NL: "Nagaland", OR: "Odisha",
  PB: "Punjab", RJ: "Rajasthan", SK: "Sikkim", TN: "Tamil Nadu", TG: "Telangana",
  TR: "Tripura", UP: "Uttar Pradesh", UT: "Uttarakhand", WB: "West Bengal",
  AN: "Andaman and Nicobar Islands", CH: "Chandigarh", DN: "Dadra and Nagar Haveli",
  DD: "Daman and Diu", DL: "Delhi", JK: "Jammu and Kashmir", LA: "Ladakh",
  LD: "Lakshadweep", PY: "Puducherry"
};

const mapIndianStateFullName = (rawState) => {
  const code = mapIndianStateCode(rawState);
  return CODE_TO_FULL_STATE[code] || "Uttar Pradesh";
};

const cleanPhone10 = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const extractRzpErrorMessage = (err) => {
  const desc = err?.response?.data?.error?.description;
  const field = err?.response?.data?.error?.field;
  if (desc && field) return `${desc} (${field})`;
  return desc || err?.message || "Razorpay Route API error";
};

/**
 * A. Create & Configure Razorpay Route Linked Account (acc_...) for a Seller
 * 1. Creates Linked Account (/v2/accounts)
 * 2. Creates Stakeholder (/v2/accounts/:id/stakeholders)
 * 3. Requests Route Product (/v2/accounts/:id/products)
 * 4. Updates Bank Settlement Details for Penny Testing
 */
export const createLinkedAccountForSeller = async (sellerOrId) => {
  const seller = typeof sellerOrId === "string" || sellerOrId?._bsontype
    ? await Seller.findById(sellerOrId)
    : await Seller.findById(sellerOrId?._id || sellerOrId?.id);

  if (!seller) {
    return { success: false, message: "Seller not found" };
  }

  if (!isRouteConfigured()) {
    return { success: false, message: "Razorpay credentials not configured for Route" };
  }

  try {
    let accountId = seller.razorpayAccountId || "";
    const phone10 = cleanPhone10(seller.phone);
    const email = String(seller.email || "").trim().toLowerCase();
    const legalName = String(seller.storeName || seller.name || "BookVardi Seller").trim();
    const contactName = String(seller.ownerDetails?.ownerFullName || seller.name || legalName).trim();

    // Step 1: Create Linked Account if not already present
    if (!accountId) {
      const resolvedBizType = mapBusinessType(seller.businessType);
      const panVal = String(seller.documents?.panNumber || seller.ownerDetails?.ownerPan || "").trim().toUpperCase();
      const gstVal = String(seller.gstNumber || "").trim().toUpperCase();
      const isCompanyPanAllowed = !["proprietorship", "individual"].includes(resolvedBizType);
      const legalInfo = {
        ...(isCompanyPanAllowed && panVal ? { pan: panVal } : {}),
        ...(gstVal && gstVal.length === 15 ? { gst: gstVal } : {})
      };

      const rawStreet1 = String(seller.addressDetails?.addressLine1 || seller.address || "Main Market Road").trim();
      const rawStreet2 = String(seller.addressDetails?.addressLine2 || seller.addressDetails?.landmark || seller.city || "Near City Center").trim();
      const padAddr = (s, fallback) => (s.length >= 10 ? s : `${s}, ${fallback}`).slice(0, 100);

      const accountPayload = {
        email,
        phone: phone10 ? `+91${phone10}` : undefined,
        type: "route",
        reference_id: `BV${String(seller._id).slice(-16)}`,
        legal_business_name: legalName,
        business_type: resolvedBizType,
        contact_name: contactName,
        profile: {
          category: "ecommerce",
          subcategory: "fashion_and_lifestyle",
          addresses: {
            registered: {
              street1: padAddr(rawStreet1, "Main Market Road"),
              street2: padAddr(rawStreet2, "Near City Center"),
              city: seller.city || "Saharanpur",
              state: mapIndianStateCode(seller.state),
              postal_code: String(seller.pincode || "247001").replace(/\D/g, "").slice(0, 6) || "247001",
              country: "IN"
            }
          }
        },
        ...(Object.keys(legalInfo).length > 0 ? { legal_info: legalInfo } : {})
      };

      const categoryFallbacks = [
        { category: "ecommerce", subcategory: "fashion_and_lifestyle" },
        { category: "ecommerce", subcategory: "books_and_magazines" },
        { category: "ecommerce", subcategory: "ecommerce_marketplace" },
        { category: "ecommerce", subcategory: "others" },
        { category: "education", subcategory: "schools" }
      ];

      let accRes = null;
      let lastErr = null;
      for (const catPair of categoryFallbacks) {
        accountPayload.profile.category = catPair.category;
        accountPayload.profile.subcategory = catPair.subcategory;
        try {
          accRes = await rzpRequest("POST", "/v2/accounts", accountPayload);
          break;
        } catch (attemptErr) {
          lastErr = attemptErr;
          const msg = extractRzpErrorMessage(attemptErr).toLowerCase();
          if (msg.includes("state")) {
            accountPayload.profile.addresses.registered.state = mapIndianStateFullName(seller.state);
            try {
              accRes = await rzpRequest("POST", "/v2/accounts", accountPayload);
              break;
            } catch (stateRetryErr) {
              lastErr = stateRetryErr;
              const retryMsg = extractRzpErrorMessage(stateRetryErr).toLowerCase();
              if (!retryMsg.includes("subcategory") && !retryMsg.includes("category")) {
                throw stateRetryErr;
              }
            }
          } else if (!msg.includes("subcategory") && !msg.includes("category")) {
            throw attemptErr;
          }
        }
      }
      if (!accRes) {
        throw lastErr || new Error("Failed to create Razorpay Route Linked Account");
      }
      accountId = accRes.id;
      seller.razorpayAccountId = accountId;
      seller.razorpayRouteStatus = accRes.status || "created";
    }

    // Step 2: Create Stakeholder if missing
    let stakeholderId = seller.razorpayStakeholderId || "";
    if (!stakeholderId && accountId) {
      try {
        const pan = String(seller.ownerDetails?.ownerPan || seller.documents?.panNumber || "").trim().toUpperCase();
        const stakeholderPayload = {
          name: contactName,
          email,
          relationship: {
            director: true,
            executive: true
          },
          phone: {
            primary: phone10 ? `+91${phone10}` : undefined
          },
          ...(pan
            ? {
                kyc: { pan }
              }
            : {})
        };
        const stRes = await rzpRequest("POST", `/v2/accounts/${accountId}/stakeholders`, stakeholderPayload);
        stakeholderId = stRes.id;
        seller.razorpayStakeholderId = stakeholderId;
      } catch (stErr) {
        console.warn(`⚠️ [ROUTE] Stakeholder warning for ${accountId}:`, extractRzpErrorMessage(stErr));
      }
    }

    // Step 3: Request Route Product Configuration
    let productId = seller.razorpayProductId || "";
    if (!productId && accountId) {
      try {
        const prodRes = await rzpRequest("POST", `/v2/accounts/${accountId}/products`, {
          product_name: "route",
          tnc_accepted: true
        });
        productId = prodRes.id;
        seller.razorpayProductId = productId;
      } catch (prodErr) {
        console.warn(`⚠️ [ROUTE] Product request warning for ${accountId}:`, extractRzpErrorMessage(prodErr));
      }
    }

    // Step 4: Configure Bank Settlement Details (triggers Razorpay Penny Testing)
    const acctNum = String(seller.bankDetails?.accountNumber || "").trim();
    const ifsc = String(seller.bankDetails?.ifscCode || "").trim().toUpperCase();
    const beneficiary = String(seller.bankDetails?.accountHolderName || contactName).trim();

    if (productId && acctNum && ifsc) {
      try {
        const updateProdRes = await rzpRequest("PATCH", `/v2/accounts/${accountId}/products/${productId}`, {
          settlements: {
            account_number: acctNum,
            ifsc_code: ifsc,
            beneficiary_name: beneficiary
          },
          tnc_accepted: true
        });
        if (updateProdRes?.activation_status) {
          seller.razorpayRouteStatus = updateProdRes.activation_status;
        }
      } catch (bankErr) {
        console.warn(`⚠️ [ROUTE] Bank settlement config warning for ${accountId}:`, extractRzpErrorMessage(bankErr));
      }
    }

    seller.razorpayRouteError = "";
    seller.razorpayRouteSyncedAt = new Date();
    await seller.save();

    console.log(`✅ [ROUTE] Linked Account ready for '${seller.storeName}': ${accountId} (${seller.razorpayRouteStatus})`);
    return {
      success: true,
      accountId,
      stakeholderId,
      productId,
      status: seller.razorpayRouteStatus
    };
  } catch (err) {
    const errMsg = extractRzpErrorMessage(err);
    console.warn(`⚠️ [ROUTE] Failed to create Linked Account for '${seller.storeName}': ${errMsg}`);
    seller.razorpayRouteError = errMsg;
    seller.razorpayRouteSyncedAt = new Date();
    await seller.save().catch(() => {});
    return { success: false, message: errMsg };
  }
};

/**
 * Fetch live Linked Account status from Razorpay
 */
export const fetchLinkedAccountStatus = async (sellerId) => {
  const seller = await Seller.findById(sellerId);
  if (!seller) return { success: false, message: "Seller not found" };
  if (!seller.razorpayAccountId) {
    return { success: false, message: "No Razorpay Linked Account ID linked to this seller yet." };
  }
  if (!isRouteConfigured()) {
    return { success: false, message: "Razorpay credentials not configured." };
  }

  try {
    const accRes = await rzpRequest("GET", `/v2/accounts/${seller.razorpayAccountId}`);
    if (accRes?.status) {
      seller.razorpayRouteStatus = accRes.status;
    }
    seller.razorpayRouteError = "";
    seller.razorpayRouteSyncedAt = new Date();
    await seller.save();
    return {
      success: true,
      accountId: seller.razorpayAccountId,
      status: seller.razorpayRouteStatus,
      raw: accRes
    };
  } catch (err) {
    const errMsg = extractRzpErrorMessage(err);
    return { success: false, message: errMsg };
  }
};

/**
 * Manually link an existing Razorpay Linked Account ID (acc_...) created in Dashboard
 */
export const linkExistingAccountToSeller = async (sellerId, accountId) => {
  const cleanAccId = String(accountId || "").trim();
  if (!cleanAccId.startsWith("acc_")) {
    return { success: false, message: "Invalid Razorpay Linked Account ID. Must start with 'acc_'." };
  }
  const seller = await Seller.findById(sellerId);
  if (!seller) return { success: false, message: "Seller not found" };

  seller.razorpayAccountId = cleanAccId;
  seller.razorpayRouteStatus = "activated";
  seller.razorpayRouteError = "";
  seller.razorpayRouteSyncedAt = new Date();

  if (isRouteConfigured()) {
    try {
      const accRes = await rzpRequest("GET", `/v2/accounts/${cleanAccId}`);
      if (accRes?.status) seller.razorpayRouteStatus = accRes.status;
    } catch (e) {}
  }

  await seller.save();
  return {
    success: true,
    accountId: seller.razorpayAccountId,
    status: seller.razorpayRouteStatus
  };
};

/**
 * B. Build per-seller Route transfer payloads for an Order
 * Strictly transfers ONLY seller's Net Product Settlement (never shipping/platform commission),
 * and sets `on_hold: true` so funds stay held until Delivery + 7-day Return Window + 1-day buffer completes.
 */
export const buildOrderRouteTransfers = async (order) => {
  if (!order || !Array.isArray(order.items) || order.items.length === 0) {
    return [];
  }

  const sellerTotals = new Map();

  for (const item of order.items) {
    const rawSellerId = item.sellerId?._id || item.sellerId || order.sellerId?._id || order.sellerId;
    if (!rawSellerId) continue;
    const sellerKey = String(rawSellerId);

    const sellerDoc = await Seller.findById(rawSellerId).select("razorpayAccountId razorpayRouteStatus storeName gstNumber commissionRate").lean().catch(() => null);
    if (!sellerDoc || !sellerDoc.razorpayAccountId) {
      continue;
    }

    let netAmount = Number(item.netSettlementAmount || 0);
    if (netAmount <= 0) {
      const itemGross = Number(item.total) || Math.max(0, Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1));
      const isExempt = isGstExempted(sellerDoc.gstNumber);
      const stl = calculateSellerSettlement(itemGross, {
        commissionRate: isExempt ? 0 : (item.commissionRate ?? sellerDoc.commissionRate ?? order.commissionRate ?? 10),
        sellerGstNumber: sellerDoc.gstNumber,
        isFullyExempted: isExempt,
        paymentMethod: order.paymentMethod || "Online",
        deliveryMode: order.deliveryMode || "third_party",
        orderTotal: order.totalAmount || order.total || itemGross,
        category: item.category || "",
        name: item.name || ""
      });
      netAmount = Number(stl.netSettlement || 0);
    }

    if (netAmount <= 0) continue;

    if (!sellerTotals.has(sellerKey)) {
      sellerTotals.set(sellerKey, {
        sellerId: rawSellerId,
        sellerStoreName: sellerDoc.storeName || item.storeName || "",
        accountId: sellerDoc.razorpayAccountId,
        amountInr: 0,
        itemIds: []
      });
    }
    const entry = sellerTotals.get(sellerKey);
    entry.amountInr = Math.round((entry.amountInr + netAmount) * 100) / 100;
    entry.itemIds.push(String(item._id || item.id || ""));
  }

  const transfers = [];
  for (const [, entry] of sellerTotals.entries()) {
    const amountPaise = Math.round(entry.amountInr * 100);
    if (amountPaise < 100) continue; // Razorpay minimum transfer is 100 paise (₹1)
    transfers.push({
      sellerId: entry.sellerId,
      sellerStoreName: entry.sellerStoreName,
      account: entry.accountId,
      amount: amountPaise,
      amountInr: entry.amountInr,
      currency: "INR",
      on_hold: true, // Strictly held until Return Window (7+1 days after delivery) finishes
      notes: {
        orderId: String(order.orderId || order._id),
        sellerId: String(entry.sellerId),
        sellerStoreName: entry.sellerStoreName,
        holdPolicy: "7d_return_window_plus_1d_buffer"
      }
    });
  }

  return transfers;
};

/**
 * B & C. Create Razorpay Route Transfers from a Captured Payment with `on_hold: true`
 */
export const createTransfersForPayment = async (order, paymentId) => {
  if (!order || !paymentId || !isRouteConfigured()) {
    return { success: false, skipped: true, reason: "Missing order, paymentId, or Route config" };
  }

  if (Array.isArray(order.routeTransfers) && order.routeTransfers.some(t => t.transferId && t.status !== "failed")) {
    return { success: true, alreadyCreated: true, transfers: order.routeTransfers };
  }

  const transferSpecs = await buildOrderRouteTransfers(order);
  if (transferSpecs.length === 0) {
    return { success: false, skipped: true, reason: "No seller Linked Accounts configured for items in this order" };
  }

  try {
    const payload = {
      transfers: transferSpecs.map(({ account, amount, currency, on_hold, notes }) => ({
        account,
        amount,
        currency,
        on_hold,
        notes
      }))
    };

    const res = await rzpRequest("POST", `/v1/payments/${paymentId}/transfers`, payload);
    const createdItems = Array.isArray(res?.items) ? res.items : [];

    const savedTransfers = createdItems.map((trf, idx) => {
      const spec = transferSpecs[idx] || {};
      return {
        transferId: trf.id,
        sellerId: spec.sellerId || null,
        sellerStoreName: spec.sellerStoreName || "",
        accountId: trf.recipient || spec.account || "",
        amount: (trf.amount || spec.amount || 0) / 100,
        currency: trf.currency || "INR",
        status: trf.on_hold ? "on_hold" : (trf.status || "processed"),
        onHold: Boolean(trf.on_hold),
        onHoldUntil: trf.on_hold_until ? new Date(trf.on_hold_until * 1000) : null,
        createdAt: new Date(),
        updatedAt: new Date()
      };
    });

    order.routeTransfers = savedTransfers;
    order.routeStatus = savedTransfers.length > 0 ? "on_hold" : "none";

    // Also tag individual order items
    if (Array.isArray(order.items)) {
      order.items.forEach(item => {
        const itSellerId = String(item.sellerId?._id || item.sellerId || order.sellerId?._id || order.sellerId || "");
        const matchedTrf = savedTransfers.find(t => String(t.sellerId || "") === itSellerId) || savedTransfers[0];
        if (matchedTrf) {
          item.razorpayTransferId = matchedTrf.transferId;
          item.razorpayAccountId = matchedTrf.accountId;
          item.routeTransferStatus = matchedTrf.onHold ? "on_hold" : "processed";
          item.routeTransferAmount = matchedTrf.amount;
        }
      });
    }

    await order.save();
    console.log(`✅ [ROUTE] Created ${savedTransfers.length} held transfer(s) for Order ${order.orderId} (Payment ${paymentId})`);
    return { success: true, transfers: savedTransfers };
  } catch (err) {
    const errMsg = extractRzpErrorMessage(err);
    console.warn(`⚠️ [ROUTE] Transfer creation failed for Order ${order.orderId}:`, errMsg);
    return { success: false, message: errMsg };
  }
};

/**
 * C. Release Settlement Hold (`on_hold: false`) when Return Window completes
 */
export const releaseTransferHold = async (transferId, { onHoldUntil = null } = {}) => {
  if (!transferId || !isRouteConfigured()) {
    return { success: false, message: "Missing transferId or Route credentials" };
  }

  try {
    const payload = onHoldUntil
      ? { on_hold: true, on_hold_until: Math.floor(new Date(onHoldUntil).getTime() / 1000) }
      : { on_hold: false };

    const res = await rzpRequest("PATCH", `/v1/transfers/${transferId}`, payload);
    console.log(`✅ [ROUTE] Transfer ${transferId} hold updated (on_hold=${payload.on_hold})`);
    return { success: true, transfer: res };
  } catch (err) {
    const errMsg = extractRzpErrorMessage(err);
    console.warn(`⚠️ [ROUTE] Failed to release hold on transfer ${transferId}:`, errMsg);
    return { success: false, message: errMsg };
  }
};

/**
 * D. Reverse a Transfer (Full or Partial) back to BookVardi Primary Account on Cancel/Return
 */
export const reverseTransfer = async (transferId, amountInInr = null, notes = {}) => {
  if (!transferId || !isRouteConfigured()) {
    return { success: false, message: "Missing transferId or Route credentials" };
  }

  try {
    const payload = {
      ...(amountInInr && Number(amountInInr) > 0 ? { amount: Math.round(Number(amountInInr) * 100) } : {}),
      notes
    };
    const res = await rzpRequest("POST", `/v1/transfers/${transferId}/reversals`, payload);
    console.log(`✅ [ROUTE] Transfer ${transferId} reversed! Reversal ID: ${res.id}`);
    return { success: true, reversalId: res.id, reversal: res };
  } catch (err) {
    const errMsg = extractRzpErrorMessage(err);
    console.warn(`⚠️ [ROUTE] Transfer reversal failed for ${transferId}:`, errMsg);
    return { success: false, message: errMsg };
  }
};

/**
 * D. Reverse all active Route transfers on an Order (used during cancellation / return)
 */
export const reverseAllOrderTransfers = async (order, reason = "Order cancelled/returned") => {
  if (!order || !Array.isArray(order.routeTransfers) || order.routeTransfers.length === 0) {
    return { success: true, reversedCount: 0 };
  }

  let reversedCount = 0;
  for (const trf of order.routeTransfers) {
    if (!trf.transferId || trf.status === "reversed" || trf.status === "failed") continue;

    const revRes = await reverseTransfer(trf.transferId, null, {
      orderId: String(order.orderId || order._id),
      reason
    });

    if (revRes.success) {
      trf.status = "reversed";
      trf.onHold = false;
      trf.reversalId = revRes.reversalId;
      trf.reversedAmount = trf.amount;
      trf.updatedAt = new Date();
      reversedCount++;

      if (Array.isArray(order.items)) {
        order.items.forEach(item => {
          if (item.razorpayTransferId === trf.transferId) {
            item.routeTransferStatus = "reversed";
            item.routeReversalId = revRes.reversalId;
          }
        });
      }
    }
  }

  if (reversedCount > 0) {
    order.routeStatus = "reversed";
    await order.save().catch(() => {});
  }

  return { success: true, reversedCount };
};

/**
 * E. Verify Razorpay Webhook HMAC SHA256 Signature
 */
export const verifyWebhookSignature = (rawBody, signature) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET || "";
  if (!secret || !signature || !rawBody) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  return expected === signature;
};

/**
 * E. Process Razorpay Route Webhook Events
 */
export const handleRouteWebhookEvent = async (eventPayload) => {
  const eventName = String(eventPayload?.event || "").trim();
  const entity = eventPayload?.payload?.transfer?.entity ||
    eventPayload?.payload?.reversal?.entity ||
    eventPayload?.payload?.account?.entity ||
    eventPayload?.payload?.product?.entity ||
    eventPayload?.payload?.merchant_product?.entity ||
    eventPayload?.payload?.settlement?.entity ||
    eventPayload?.payload?.refund?.entity ||
    null;

  if (!eventName || !entity) {
    return { handled: false, reason: "Unrecognized webhook payload" };
  }

  // 1. Account & Route Product Activation / Status Webhooks
  if (eventName.startsWith("account.") || eventName.startsWith("product.route.")) {
    const accountId = entity.account_id || entity.id;
    const seller = await Seller.findOne({ razorpayAccountId: accountId });
    if (seller) {
      const statusMap = {
        "account.activated": "activated",
        "account.instantly_activated": "activated",
        "account.activated_kyc_pending": "activated",
        "account.under_review": "under_review",
        "account.needs_clarification": "needs_clarification",
        "account.rejected": "suspended",
        "account.suspended": "suspended",
        "product.route.activated": "activated",
        "product.route.under_review": "under_review",
        "product.route.needs_clarification": "needs_clarification",
        "product.route.rejected": "suspended"
      };
      seller.razorpayRouteStatus = statusMap[eventName] || entity.activation_status || entity.status || seller.razorpayRouteStatus;
      seller.razorpayRouteSyncedAt = new Date();
      await seller.save();
      console.log(`🔔 [ROUTE WEBHOOK] ${eventName} updated seller '${seller.storeName}' (${accountId})`);
      return { handled: true, event: eventName, sellerId: seller._id };
    }
    return { handled: false, reason: `Seller not found for account ${accountId}` };
  }

  // 2. Settlement Processed Webhook
  if (eventName === "settlement.processed") {
    console.log(`🔔 [ROUTE WEBHOOK] settlement.processed received: ${entity.id} (UTR: ${entity.utr || "N/A"})`);
    return { handled: true, event: eventName, settlementId: entity.id };
  }

  // 2. Transfer Lifecycle Webhooks
  if (eventName.startsWith("transfer.")) {
    const transferId = entity.id;
    const order = await Order.findOne({
      $or: [
        { "routeTransfers.transferId": transferId },
        { "items.razorpayTransferId": transferId }
      ]
    });

    if (!order) {
      return { handled: false, reason: `Order not found for transfer ${transferId}` };
    }

    const trfRecord = (order.routeTransfers || []).find(t => t.transferId === transferId);
    const utr = entity.recipient_settlement_id || entity.settlement_utr || "";

    if (eventName === "transfer.processed") {
      const nextState = entity.on_hold ? "on_hold" : "processed";
      if (trfRecord) {
        trfRecord.status = nextState;
        trfRecord.onHold = Boolean(entity.on_hold);
        trfRecord.updatedAt = new Date();
      }
      order.routeStatus = nextState;
      (order.items || []).forEach(it => {
        if (it.razorpayTransferId === transferId) it.routeTransferStatus = nextState;
      });
    } else if (eventName === "transfer.settled") {
      if (trfRecord) {
        trfRecord.status = "settled";
        trfRecord.onHold = false;
        trfRecord.settledAt = new Date();
        trfRecord.utr = utr || trfRecord.utr;
        trfRecord.updatedAt = new Date();
      }
      order.routeStatus = "settled";
      (order.items || []).forEach(it => {
        if (it.razorpayTransferId === transferId) {
          it.routeTransferStatus = "settled";
          it.routeSettledAt = new Date();
          it.routeSettlementUtr = utr || it.routeSettlementUtr;
          it.settlementStatus = "paid_out";
        }
      });
    } else if (eventName === "transfer.failed") {
      const errDesc = entity.error?.description || "Transfer failed";
      if (trfRecord) {
        trfRecord.status = "failed";
        trfRecord.error = errDesc;
        trfRecord.updatedAt = new Date();
      }
      order.routeStatus = "failed";
      (order.items || []).forEach(it => {
        if (it.razorpayTransferId === transferId) it.routeTransferStatus = "failed";
      });
    } else if (eventName === "transfer.reversed" || eventName === "transfer.partially_reversed") {
      const revStatus = eventName === "transfer.partially_reversed" ? "partially_reversed" : "reversed";
      if (trfRecord) {
        trfRecord.status = revStatus;
        trfRecord.onHold = false;
        trfRecord.reversedAmount = (entity.amount_reversed || 0) / 100;
        trfRecord.updatedAt = new Date();
      }
      order.routeStatus = revStatus;
      (order.items || []).forEach(it => {
        if (it.razorpayTransferId === transferId) it.routeTransferStatus = revStatus;
      });
    }

    await order.save();
    console.log(`🔔 [ROUTE WEBHOOK] ${eventName} processed for Order ${order.orderId} (Transfer ${transferId})`);
    return { handled: true, event: eventName, orderId: order.orderId };
  }

  return { handled: false, reason: `Unhandled event ${eventName}` };
};

export default {
  isRouteConfigured,
  createLinkedAccountForSeller,
  fetchLinkedAccountStatus,
  linkExistingAccountToSeller,
  buildOrderRouteTransfers,
  createTransfersForPayment,
  releaseTransferHold,
  reverseTransfer,
  reverseAllOrderTransfers,
  verifyWebhookSignature,
  handleRouteWebhookEvent
};
