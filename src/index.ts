import cors from "@fastify/cors";
import Fastify from "fastify";
import { env } from "./config/env.js";
import { migrate } from "./db/database.js";
import { registerApiRoutes } from "./routes/api.js";

migrate();

const app = Fastify({
  logger: true
});

await app.register(cors, {
  origin: true
});

await app.register(registerApiRoutes);

await app.listen({
  port: env.PORT,
  host: "0.0.0.0"
});
