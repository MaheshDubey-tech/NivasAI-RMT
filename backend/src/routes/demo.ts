import { Router } from "express";
import { Role } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { requireDemoRole } from "../middleware/auth";

export const demoRouter = Router();
demoRouter.get("/profile", requireDemoRole, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { id: true, name: true, email: true, role: true, society: { select: { name: true } }, flat: { include: { floor: { include: { building: true } } } }, department: true } });
    if (!user) return res.status(404).json({ error: "Demo user not found" });
    res.json(user);
  } catch (error) { next(error); }
});

demoRouter.get("/roles", async (_req, res, next) => {
  try {
    const samples = [
      { role: Role.RESIDENT, email: "resident@nivas.demo" },
      { role: Role.ADMIN, email: "admin@nivas.demo" },
      { role: Role.AUTHORITY, email: "authority3@nivas.demo" },
    ];
    const roles = await Promise.all(samples.map(({ role, email }) => prisma.user.findFirst({ where: { email, role, society: { slug: "nivas-residency" } }, select: { role: true, name: true, department: { select: { name: true } }, flat: { select: { number: true, floor: { select: { building: { select: { name: true } } } } } }, society: { select: { name: true } } } })));
    res.json(roles.filter(Boolean));
  } catch (error) { next(error); }
});

demoRouter.get("/structure", async (_req, res, next) => {
  try {
    const buildings = await prisma.building.findMany({ where: { society: { slug: "nivas-residency" } }, include: { floors: { orderBy: { number: "asc" }, include: { flats: { orderBy: { number: "asc" } } } } }, orderBy: { name: "asc" } });
    res.json(buildings);
  } catch (error) { next(error); }
});
