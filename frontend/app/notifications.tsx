"use client";

import { useEffect, useState } from "react";
import { Bell, Check } from "lucide-react";
import { api } from "@/lib/api";

type Notification = { id: string; title: string; body: string; createdAt: string; readAt: string | null; type: string };

export default function Notifications({ onOpenWork }: { onOpenWork: () => void }) {
  const [items, setItems] = useState<Notification[]>([]);
  const [open, setOpen] = useState(false);
  async function refresh() { try { setItems(await api<Notification[]>("assistant/notifications")); } catch { /* A transient polling failure should not interrupt the workspace. */ } }
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 30_000); return () => window.clearInterval(timer); }, []);
  async function read(item: Notification) {
    if (!item.readAt) { await api(`assistant/notifications/${item.id}/read`, { method: "PATCH", body: JSON.stringify({}) }).catch(() => {}); setItems((rows) => rows.map((row) => row.id === item.id ? { ...row, readAt: new Date().toISOString() } : row)); }
    setOpen(false); if (item.type === "ASSIGNED" || item.type === "STATUS_UPDATE") onOpenWork();
  }
  const unread = items.filter((item) => !item.readAt).length;
  return <div className="relative"><button type="button" onClick={() => setOpen((value) => !value)} aria-label={`${unread} unread notifications`} className="relative grid h-10 w-10 place-items-center rounded-xl text-slate-600 hover:bg-slate-100"><Bell size={18}/>{unread > 0 && <span className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full border-2 border-white bg-rose-500"/>}</button>{open && <div className="absolute right-0 top-12 z-50 w-[min(360px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"><div className="flex items-center justify-between border-b border-slate-100 px-4 py-3"><strong className="text-sm">Notifications</strong><button className="text-xs text-slate-500" onClick={() => void refresh()}>Refresh</button></div><div className="max-h-96 overflow-auto">{items.length ? items.map((item) => <button key={item.id} onClick={() => void read(item)} className={`block w-full border-b border-slate-50 px-4 py-3 text-left hover:bg-slate-50 ${item.readAt ? "opacity-70" : "bg-[#f4f8f3]"}`}><span className="flex items-center justify-between gap-3 text-sm font-medium">{item.title}{item.readAt && <Check size={14} className="text-emerald-700"/>}</span><span className="mt-1 block text-xs leading-5 text-slate-600">{item.body}</span><span className="mt-1 block text-[10px] text-slate-400">{new Date(item.createdAt).toLocaleString()}</span></button>) : <p className="p-5 text-center text-sm text-slate-500">Nothing new right now.</p>}</div></div>}</div>;
}
