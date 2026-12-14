import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { Role } from "@prisma/client";

export type SessionUser = { id: string; role: Role; societyId: string };
declare global { namespace Express { interface Request { user?: SessionUser } } }

export function requireAuth(request: Request, response: Response, next: NextFunction) {
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token || !process.env.JWT_SECRET) return response.status(401).json({ error: "Authentication required" });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (typeof decoded !== "object" || !decoded || typeof decoded.id !== "string" || typeof decoded.societyId !== "string" || !Object.values(Role).includes(decoded.role as Role)) {
      return response.status(401).json({ error: "Session is invalid or expired" });
    }
    request.user = { id: decoded.id, role: decoded.role as Role, societyId: decoded.societyId };
    next();
  } catch {
    return response.status(401).json({ error: "Session is invalid or expired" });
  }
}

export function allowRoles(...roles: Role[]) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (!request.user || !roles.includes(request.user.role)) return response.status(403).json({ error: "You do not have permission to perform this action" });
    next();
  };
}
