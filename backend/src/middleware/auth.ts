import type { NextFunction, Request, Response } from "express";
import { Role } from "@prisma/client";
import { prisma } from "../lib/prisma";

export type SessionUser = { id: string; role: Role; societyId: string };
declare global { namespace Express { interface Request { user?: SessionUser } } }

/** Public demo role selection; this is intentionally not a production identity system. */
export async function requireDemoRole(request: Request, response: Response, next: NextFunction) {
  const role = request.header("x-demo-role") as Role | undefined;
  if (!role || !Object.values(Role).includes(role)) return response.status(400).json({ error: "Choose a demo role to continue" });
  try {
    const demoEmail: Record<Role, string> = { [Role.RESIDENT]: "resident@nivas.demo", [Role.ADMIN]: "admin@nivas.demo", [Role.AUTHORITY]: "authority3@nivas.demo" };
    const user = await prisma.user.findFirst({
      where: { role, email: demoEmail[role], society: { slug: "nivas-residency" } },
      select: { id: true, role: true, societyId: true },
    });
    if (!user) return response.status(503).json({ error: "Demo records are unavailable. Run the database seed first." });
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
