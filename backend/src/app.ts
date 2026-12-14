import cors from "cors";
import express from "express";
import { authRouter } from "./routes/auth";
import { apiRouter } from "./routes/api";
import { ZodError } from "zod";

export const app = express();

app.disable("x-powered-by");
app.use(cors({ origin: process.env.FRONTEND_URL ?? "http://localhost:3000", credentials: true }));
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_request, response) => {
  response.status(200).json({ status: "ok", service: "nivas-ai-api" });
});

app.use("/api/v1/auth", authRouter);
app.use("/api/v1", apiRouter);

app.use((_request, response) => {
  response.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
});

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  if (error instanceof ZodError) return response.status(400).json({ error: "Please check the submitted information", details: error.issues.map((item) => ({ field: item.path.join("."), message: item.message })) });
  if (error instanceof Error && error.name === "MulterError") return response.status(400).json({ error: error.message });
  if (error instanceof Error && error.message === "Only JPG, PNG and WEBP photos are supported") return response.status(400).json({ error: error.message });
  console.error("Request failed", error);
  return response.status(500).json({ error: "An unexpected server error occurred" });
});
