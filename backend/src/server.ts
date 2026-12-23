import "dotenv/config";
import { createServer } from "node:http";
import { app } from "./app";
import { attachPlivoLiveAudio } from "./routes/integrations";

const port = Number(process.env.PORT ?? 4000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid TCP port");
}

const server = createServer(app);
attachPlivoLiveAudio(server);
server.listen(port, () => {
  console.info(`Nivas AI API listening on port ${port}`);
});
