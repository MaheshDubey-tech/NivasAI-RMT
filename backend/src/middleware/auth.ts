import type { NextFunction, Request, Response } from "express";
import { Role } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { readSession } from "../auth/credentials";

export type SessionUser = { id: string; role: Role; societyId: string };
declare global { namespace Express { interface Request { user?: SessionUser } } }

/** Resolve identity and role from a signed, HttpOnly session and the database. */
export async function requireAuth(request: Request, response: Response, next: NextFunction) {
  try {
    const session = readSession(request.headers.cookie);
    if (!session) return response.status(401).json({ error: "Please sign in to continue." });
    const user = await prisma.user.findUnique({ where: { id: session.sub }, select: { id: true, role: true, societyId: true, authVersion: true } });
    if (!user || user.authVersion !== session.ver || !Object.values(Role).includes(user.role)) return response.status(401).json({ error: "Your session has expired. Please sign in again." });
    request.user = user;
    next();
  } catch (error) { next(error); }
}

export function allowRoles(...roles: Role[]) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (!request.user || !roles.includes(request.user.role)) return response.status(403).json({ error: "You do not have permission to perform this action" });
    next();
  };
}
