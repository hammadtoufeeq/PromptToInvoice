import mongoose from "mongoose";

const MONGODB_URI =
  process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/PromptToInvoice";

// Retry instead of killing the process: if the server exits, every request
// from the frontend fails with a generic "Failed to fetch".
export const connectDB = async () => {
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    console.log("DB CONNECTED");
  } catch (err) {
    console.error("DB connection failed:", err.message, "- retrying in 5s");
    setTimeout(connectDB, 5000);
  }
};
