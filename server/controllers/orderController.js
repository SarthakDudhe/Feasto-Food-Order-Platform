import orderModel from "../models/orderModel.js";
import userModel from "../models/userModel.js"
import Stripe from "stripe"
import { getCouponDiscount } from "../utils/coupons.js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)

const PREDEFINED_RIDERS = [
  "Aarav Sharma",
  "Rohan Verma",
  "Vikram Singh",
  "Kabir Patel",
  "Arjun Mehta",
  "Siddharth Nair",
];

const pickRandomRider = () =>
  PREDEFINED_RIDERS[Math.floor(Math.random() * PREDEFINED_RIDERS.length)];

const AUTO_DISPATCH_MS = (Number(process.env.AUTO_DISPATCH_SECONDS) || 25) * 1000;
const AUTO_DELIVER_MS = (Number(process.env.AUTO_DELIVER_SECONDS) || 35) * 1000;

/**
 * Automatically advances active paid orders:
 * - Food Processing -> Out for delivery (with auto-assigned rider) after AUTO_DISPATCH_MS
 * - Out for delivery -> Delivered after AUTO_DELIVER_MS (30-40s default: 35s)
 */
const syncSingleOrderLifecycle = async (order) => {
  if (!order || order.status === "Delivered") return order;

  const now = Date.now();
  let changed = false;

  if (order.status === "Food Processing" && order.payment) {
    const baseTime = new Date(order.date || now).getTime();
    if (now - baseTime >= AUTO_DISPATCH_MS) {
      order.status = "Out for delivery";
      if (!order.riderName) {
        order.riderName = pickRandomRider();
      }
      order.outForDeliveryAt = order.outForDeliveryAt || new Date();
      order.riderUpdatedAt = new Date();
      changed = true;
    }
  }

  if (order.status === "Out for delivery") {
    if (!order.riderName) {
      order.riderName = pickRandomRider();
      changed = true;
    }
    if (!order.outForDeliveryAt) {
      order.outForDeliveryAt = order.riderUpdatedAt || new Date();
      changed = true;
    }

    const dispatchTime = new Date(order.outForDeliveryAt).getTime();
    if (now - dispatchTime >= AUTO_DELIVER_MS) {
      order.status = "Delivered";
      order.deliveredAt = new Date();
      changed = true;
    }
  }

  if (changed) {
    await order.save();
  }
  return order;
};

const syncAllActiveOrders = async () => {
  try {
    const activeOrders = await orderModel.find({
      status: { $in: ["Food Processing", "Out for delivery"] },
    });
    await Promise.all(activeOrders.map((order) => syncSingleOrderLifecycle(order)));
  } catch (error) {
    console.error("Error syncing order lifecycle:", error.message);
  }
};


//Placing user Order from frontend
const placeOrder = async (req,res) => {

const frontend_url = process.env.FRONTEND_URL || "http://localhost:5173"

  try {
    const subtotal = req.body.items.reduce((total,item)=>total + (item.price * item.quantity),0);
    const deliveryFee = subtotal === 0 ? 0 : 2;
    const { coupon, discount } = getCouponDiscount(req.body.couponCode,subtotal);
    const orderAmount = subtotal - discount + deliveryFee;

    const newOrder = new orderModel({
        userId:req.body.userId,
        items:req.body.items,
        amount:orderAmount,
        address:req.body.address,
        notes:req.body.notes || "",
        coupon:coupon ? {
            code:coupon.code,
            discount
        } : null,
    })

await newOrder.save();
await userModel.findByIdAndUpdate(req.body.userId,{cartData:{}});

const line_Items = req.body.items.map((item)=>({
price_data:{
    currency:"inr",
    product_data:{
        name:item.name
    },
    unit_amount:item.price*100*90
},
quantity:item.quantity
}))

if (deliveryFee > 0) {
line_Items.push({
    price_data:{
        currency:"inr",
        product_data:{
            name:"Delivery Charges"
        },
        unit_amount:deliveryFee*100*90
    },
    quantity:1
})
}

const sessionConfig = {
    line_items:line_Items,
    mode:"payment",
    success_url:`${frontend_url}/verify?success=true&orderId=${newOrder._id}`,
       cancel_url:`${frontend_url}/verify?success=false&orderId=${newOrder._id}`,
}

if (coupon && discount > 0) {
    const stripeCoupon = await stripe.coupons.create({
        amount_off:Math.round(discount*100*90),
        currency:"inr",
        duration:"once",
        name:`${coupon.code} discount`
    })

    sessionConfig.discounts = [{coupon:stripeCoupon.id}]
}

const session = await stripe.checkout.sessions.create(sessionConfig)

res.json({success:true,session_url:session.url})

  } catch (error) {
        console.log(error.message)
    res.json({success:false,message:"Error"})
  }  
}


const verifyOrder = async (req,res) => {
     const{orderId,success}=req.body;
    try {
       if (success == "true") {
        await orderModel.findByIdAndUpdate(orderId,{payment:true, date: new Date()});
        res.json({success:true,message:"Paid"})
       }
       else{
        await orderModel.findByIdAndDelete(orderId);
        res.json({success:false,message:"Payment Failed"})
       }


    } catch (error) {
                console.log(error.message)
    res.json({success:false,message:"Error"})
    }
}

//User Orders for Frontend
const userOrders = async (req,res) => {
    try {
        const orders = await orderModel.find({userId:req.body.userId}).sort({ date: -1, _id: -1 })
        await Promise.all(orders.map((o) => syncSingleOrderLifecycle(o)));
        res.json({success:true,data:orders})
    } catch (error) {
    console.log(error.message)
    res.json({success:false,message:"Error"}) 
    }
}

//List orders for admin panel
const listOrders = async (req,res) => {
    try {
     const orders = await orderModel.find({})
     await Promise.all(orders.map((o) => syncSingleOrderLifecycle(o)));
    res.json({success:true,data:orders})    
    } catch (error) {
          console.log(error.message)
    res.json({success:false,message:"Error"})   
    }
   
}

//Api for updating the order status
const updateStatus = async(req,res)=>{
    try {
        const { orderId, status } = req.body;
        const existingOrder = await orderModel.findById(orderId);
        if (!existingOrder) {
          return res.json({success:false,message:"Order not found"});
        }

        if (existingOrder.status === "Delivered") {
          return res.json({success:false,message:"Delivered orders are locked and cannot be modified"});
        }

        const updatePayload = { status };
        if (status === "Out for delivery") {
          if (!existingOrder.riderName) {
            updatePayload.riderName = pickRandomRider();
          }
          updatePayload.outForDeliveryAt = existingOrder.outForDeliveryAt || new Date();
          updatePayload.riderUpdatedAt = new Date();
        } else if (status === "Delivered") {
          if (!existingOrder.riderName) {
            updatePayload.riderName = pickRandomRider();
          }
          updatePayload.deliveredAt = new Date();
        }

        const order = await orderModel.findByIdAndUpdate(orderId, updatePayload, { new: true });

        res.json({success:true,message:"Status Updated Successfully", data: order});
    } catch (error) {
    console.log(error.message)
    res.json({success:false,message:"Error"})     
    }
}

// Retrieve a single order detail (for customer tracking)
const getOrderDetail = async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) {
      return res.json({ success: false, message: "Order ID is required" });
    }
    const order = await orderModel.findById(orderId);
    
    if (!order) {
      return res.json({ success: false, message: "Order not found" });
    }

    await syncSingleOrderLifecycle(order);

    res.json({ success: true, data: order });
  } catch (error) {
    console.log("Error in getOrderDetail:", error.message);
    res.json({ success: false, message: "Error fetching order detail" });
  }
}

// Get order statistics and analytics for Admin Dashboard
const getOrderAnalytics = async (req, res) => {
  try {
    const orders = await orderModel.find({ payment: true });
    
    let totalRevenue = 0;
    let totalOrders = orders.length;
    let categorySales = {};
    let dailyRevenue = {};

    // Initialize last 7 days of daily revenue
    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const dateString = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      dailyRevenue[dateString] = 0;
    }

    orders.forEach(order => {
      totalRevenue += order.amount;
      
      // Calculate daily trends
      if (order.date) {
        const orderDate = new Date(order.date);
        const dateString = orderDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        if (dailyRevenue[dateString] !== undefined) {
          dailyRevenue[dateString] += order.amount;
        }
      }

      // Calculate category counts
      if (order.items) {
        order.items.forEach(item => {
          const category = item.category || "Other";
          const qty = item.quantity || 1;
          const salesVal = item.price * qty;
          categorySales[category] = (categorySales[category] || 0) + salesVal;
        });
      }
    });

    const averageOrderValue = totalOrders > 0 ? (totalRevenue / totalOrders) : 0;

    // Convert dailyRevenue to array for chart line
    const revenueTrend = Object.keys(dailyRevenue).map(key => ({
      date: key,
      revenue: Math.round(dailyRevenue[key])
    }));

    // Convert categorySales to array
    const categoryTrend = Object.keys(categorySales).map(key => ({
      category: key,
      value: Math.round(categorySales[key])
    }));

    res.json({
      success: true,
      data: {
        totalRevenue: Math.round(totalRevenue),
        totalOrders,
        averageOrderValue: Math.round(averageOrderValue * 100) / 100,
        revenueTrend,
        categoryTrend,
        recentOrders: orders.slice(-5).reverse() // Last 5 orders
      }
    });
  } catch (error) {
    console.error(error.message);
    res.json({ success: false, message: "Error" });
  }
};

// Assign a delivery rider name to an order
const assignRider = async (req, res) => {
  try {
    const { orderId, riderName, riderLat, riderLng } = req.body;

    if (!orderId || !riderName) {
      return res.json({ success: false, message: "orderId and riderName are required" });
    }

    const existingOrder = await orderModel.findById(orderId);
    if (!existingOrder) {
      return res.json({ success: false, message: "Order not found" });
    }

    if (existingOrder.status === "Delivered") {
      return res.json({ success: false, message: "Delivered orders are locked and cannot be modified" });
    }

    const updatePayload = {
      riderName,
      riderUpdatedAt: new Date(),
    };

    if (existingOrder.status === "Food Processing") {
      updatePayload.status = "Out for delivery";
      updatePayload.outForDeliveryAt = existingOrder.outForDeliveryAt || new Date();
    }

    // Only update coordinates if both are provided and are valid numbers
    if (riderLat !== undefined && riderLng !== undefined &&
        !isNaN(parseFloat(riderLat)) && !isNaN(parseFloat(riderLng))) {
      updatePayload.riderLat = parseFloat(riderLat);
      updatePayload.riderLng = parseFloat(riderLng);
    }

    const order = await orderModel.findByIdAndUpdate(orderId, updatePayload, { new: true });

    res.json({ success: true, message: "Rider assigned successfully", data: order });
  } catch (error) {
    console.error(error.message);
    res.json({ success: false, message: "Error assigning rider" });
  }
};

// Submit Order Delivery Review
const submitRiderReview = async (req, res) => {
  try {
    const { orderId, rating } = req.body;
    if (!orderId || !rating) {
      return res.json({ success: false, message: "orderId and rating are required" });
    }

    const order = await orderModel.findById(orderId);
    if (!order) {
      return res.json({ success: false, message: "Order not found" });
    }

    if (order.isRated) {
      return res.json({ success: false, message: "Order already rated" });
    }

    order.riderRating = rating;
    order.isRated = true;
    await order.save();

    res.json({ success: true, message: "Review submitted successfully!" });
  } catch (error) {
    console.error(error.message);
    res.json({ success: false, message: "Error submitting review" });
  }
}

export {placeOrder,verifyOrder,userOrders,listOrders,updateStatus,getOrderDetail,getOrderAnalytics,assignRider,submitRiderReview,syncAllActiveOrders}
