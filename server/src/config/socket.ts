import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { KDS_ROLES, type OrderDto } from "@food/shared";
import { env } from "./env.js";
import { resolveSession } from "../middleware/auth.js";
import { updateOrderStatus } from "../services/orderService.js";
import { logger } from "../utils/logger.js";

let io: Server | null = null;

function publicStatus(order: OrderDto) {
  return {
    id: order.id,
    tokenNumber: order.tokenNumber,
    status: order.status,
    updatedAt: order.updatedAt
  };
}

export function initSocket(server: HttpServer) {
  io = new Server(server, {
    cors: {
      origin: env.CORS_ORIGIN.split(",").map((origin) => origin.trim()),
      credentials: true
    }
  });

  io.use(async (socket, next) => {
    if (socket.handshake.auth?.publicDisplay === true) {
      socket.data.publicDisplay = true;
      return next();
    }

    const token = socket.handshake.auth?.token;
    if (!token || typeof token !== "string") return next(new Error("Missing token"));

    try {
      const user = await resolveSession(token);
      socket.data.user = user;
      return next();
    } catch {
      return next(new Error("Invalid token"));
    }
  });

  io.on("connection", (socket) => {
    if (socket.data.publicDisplay) {
      socket.join("ready-display:"+String(socket.handshake.auth.restaurantId || ""));
      return;
    }

    const user = socket.data.user as Express.User | undefined;
    if (!user || !KDS_ROLES.includes(user.role)) {
      socket.disconnect(true);
      return;
    }

    socket.join("kds:"+user.restaurantId);
    socket.join("account:"+user.id);
    socket.on("order:ready", async (payload: { orderId: number }) => {
      try {
        if(user.role === "admin") throw new Error("Read-only account");
        const order = await updateOrderStatus(Number(payload.orderId), user.restaurantId!, "ready", user);
        broadcastOrderStatus(order);
      } catch (error) {
        socket.emit("error:toast", {
          message: error instanceof Error ? error.message : "Unable to mark order ready"
        });
      }
    });
  });

  logger.info("Socket.io initialized");
  return io;
}

export function broadcastNewOrder(order: OrderDto) {
  io?.to("kds:"+order.restaurantId).emit("order:new", order);
  io?.to("ready-display:"+order.restaurantId).emit("order:status", publicStatus(order));
}

export function broadcastOrderStatus(order: OrderDto) {
  io?.to("kds:"+order.restaurantId).emit("order:status", order);
  io?.to("ready-display:"+order.restaurantId).emit("order:status", publicStatus(order));
}

export function disconnectRestaurant(id:string){ io?.in("kds:"+id).disconnectSockets(true);io?.in("ready-display:"+id).disconnectSockets(true); }
export function disconnectAccount(id: number) {
  io?.in("account:"+id).disconnectSockets(true);
}
