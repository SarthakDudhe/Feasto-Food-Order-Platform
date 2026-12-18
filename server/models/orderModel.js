import mongoose from "mongoose"


const orderSchema = new mongoose.Schema({
  userId:           { type: String,  required: true },
  items:            { type: Array,   required: true },
  amount:           { type: Number,  required: true },
  address:          { type: Object,  required: true },
  coupon:           { type: Object,  default: null  },
  status:           { type: String,  default: "Food Processing" },
  date:             { type: Date,    default: Date.now },
  payment:          { type: Boolean, default: false  },

  // Customer notes / cooking instructions (e.g., "Less spicy, no onions")
  notes:            { type: String,  default: "" },

  // ── Rider assignment ──────────────────────────────────────────────
  riderName:        { type: String,  default: "" },

  // GPS coordinates (optional)
  // [lng, lat] in decimal degrees – used to place the live map pin
  riderLat:         { type: Number,  default: null },
  riderLng:         { type: Number,  default: null },

  // Timestamp of the last location update
  riderUpdatedAt:   { type: Date,    default: null },
  outForDeliveryAt: { type: Date,    default: null },
  deliveredAt:      { type: Date,    default: null },

  // ── Order Rating ─────────────────────────────────────────────────────
  riderRating:      { type: Number,  default: 0 },
  isRated:          { type: Boolean, default: false }
})

const orderModel = mongoose.models.order || mongoose.model("order",orderSchema) 
export default orderModel
