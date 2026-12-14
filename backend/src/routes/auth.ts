import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";

export const authRouter = Router();
const credentials = z.object({ email: z.string().email(), password: z.string().min(8) });

authRouter.get("/structure", async (_req, res, next) => {
  try {
    const society = await prisma.society.findUnique({ where: { slug: "nivas-residency" } });
    if (!society) return res.json([]);
    const buildings = await prisma.building.findMany({
      where: { societyId: society.id },
      include: { floors: { orderBy: { number: "asc" }, include: { flats: { orderBy: { number: "asc" } } } } },
      orderBy: { name: "asc" },
    });
    res.json(buildings);
  } catch (error) { next(error); }
});

authRouter.post("/login", async (req, res, next) => {
  try {
    const input = credentials.parse(req.body);
    const user = await prisma.user.findFirst({ where: { email: input.email.toLowerCase() }, include: { flat: { include: { floor: { include: { building: true } } } }, department: true, society: true } });
    if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) return res.status(401).json({ error: "Email or password is incorrect" });
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not configured");
    const token = jwt.sign({ id: user.id, role: user.role, societyId: user.societyId }, process.env.JWT_SECRET, { expiresIn: "12h" });
    const { passwordHash: _secret, ...safeUser } = user;
    return res.json({ token, user: safeUser });
  } catch (error) { next(error); }
});

authRouter.post("/register", async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().min(2).max(100), email: z.string().email(), password: z.string().min(8), flatId: z.string().min(1) }).parse(req.body);
    const flat = await prisma.flat.findUnique({ where: { id: input.flatId }, include: { floor: { include: { building: true } } } });
    if (!flat) return res.status(400).json({ error: "Select a valid flat" });
    const email = input.email.toLowerCase();
    const existing = await prisma.user.findUnique({ where: { societyId_email: { societyId: flat.floor.building.societyId, email } } });
    if (existing) return res.status(409).json({ error: "An account with this email already exists" });
    const user = await prisma.user.create({ data: { name: input.name, email, passwordHash: await bcrypt.hash(input.password, 12), role: "RESIDENT", societyId: flat.floor.building.societyId, flatId: flat.id } });
    return res.status(201).json({ id: user.id, name: user.name, email: user.email, role: user.role });
  } catch (error) { next(error); }
});

authRouter.get("/me", requireAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, include: { flat: { include: { floor: { include: { building: true } } } }, department: true, society: true } });
    if (!user) return res.status(401).json({ error: "Account no longer exists" });
    const { passwordHash: _secret, ...safeUser } = user;
    return res.json(safeUser);
  } catch (error) { next(error); }
});
