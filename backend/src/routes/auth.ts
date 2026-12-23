import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { clearSession, hashPassword, issueSession, readSession, verifyPassword } from "../auth/credentials";
import { allowRoles, requireAuth } from "../middleware/auth";
import { Role } from "@prisma/client";

export const authRouter = Router();
const attempts = new Map<string, { count: number; resetAt: number }>();
const userProfileSelect = { id: true, name: true, email: true, phone: true, role: true, society: { select: { name: true } }, flat: { include: { floor: { include: { building: true } } } }, department: { select: { name: true } } } as const;

authRouter.post("/login", async (req, res, next) => {
  try {
    const { email, password } = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(256) }).parse(req.body);
    const key = `${req.ip ?? "unknown"}:${email.toLowerCase()}`;
    const now = Date.now();
    const bucket = attempts.get(key) ?? { count: 0, resetAt: now + 15 * 60_000 };
    if (bucket.resetAt <= now) { bucket.count = 0; bucket.resetAt = now + 15 * 60_000; }
    bucket.count += 1; attempts.set(key, bucket);
    if (bucket.count > 10) return res.status(429).json({ error: "Too many sign-in attempts. Try again in 15 minutes." });
    const user = await prisma.user.findFirst({ where: { email: email.toLowerCase(), society: { slug: "nivas-residency" } }, select: { id: true, email: true, passwordHash: true, authVersion: true } });
    if (!user || !(await verifyPassword(password, user.passwordHash))) return res.status(401).json({ error: "Email or password is incorrect." });
    attempts.delete(key);
    res.setHeader("Set-Cookie", issueSession(user));
    res.json(await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: userProfileSelect }));
  } catch (error) { next(error); }
});

authRouter.get("/me", requireAuth, async (req, res, next) => {
  try { res.json(await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: userProfileSelect })); }
  catch (error) { next(error); }
});

authRouter.post("/logout", (_req, res) => { res.setHeader("Set-Cookie", clearSession()); res.status(204).end(); });

authRouter.patch("/password", requireAuth, async (req, res, next) => {
  try {
    const input = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(12).max(256) }).parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { id: true, passwordHash: true, authVersion: true } });
    if (!user || !(await verifyPassword(input.currentPassword, user.passwordHash))) return res.status(401).json({ error: "Current password is incorrect." });
    const updated = await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(input.newPassword), authVersion: { increment: 1 } }, select: { id: true, authVersion: true } });
    res.setHeader("Set-Cookie", issueSession(updated)); res.json({ message: "Password updated." });
  } catch (error) { next(error); }
});

authRouter.put("/people/:id/password", requireAuth, allowRoles(Role.ADMIN), async (req, res, next) => {
  try {
    const { password } = z.object({ password: z.string().min(12).max(256) }).parse(req.body);
    if (req.params.id === req.user!.id) return res.status(400).json({ error: "Use your profile to change your own password." });
    const target = await prisma.user.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId }, select: { id: true } });
    if (!target) return res.status(404).json({ error: "Account not found." });
    await prisma.user.update({ where: { id: target.id }, data: { passwordHash: await hashPassword(password), authVersion: { increment: 1 } } });
    res.json({ message: "Account password set. Share it directly with the account owner." });
  } catch (error) { next(error); }
});
