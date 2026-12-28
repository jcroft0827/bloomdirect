import Link from "next/link";
import { redirect } from "next/navigation";
import { AlertTriangle, CircleDollarSign, Mail, Package, Ticket } from "lucide-react";
import { getAdminSession } from "@/lib/auth/getAdminSession";
import { connectToDB } from "@/lib/mongoose";
import Shop from "@/models/Shop";
import ShopSession from "@/models/ShopSession";
import { readCommerceOperations } from "@/lib/bloom-websites/operations/readCommerceOperations";
import {
  OPERATION_VIEWS, OPERATION_PAGE_SIZE, OPERATION_MAX_PAGE, parseOperationView, parseOperationPage,
  type OperationView,
} from "@/lib/bloom-websites/operations/commerceOperationsPolicy";
import RefreshOperations from "./RefreshOperations";
import RecoveryJobHealth from "./RecoveryJobHealth";
import { readRecoveryJobHealth } from "@/lib/bloom-websites/operations/readRecoveryJobHealth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const views = {
  payments: { title: "Payment attention", description: "Checkouts with unresolved money or retention risk", units: "checkouts", icon: CircleDollarSign,
    guidance: "Check the recorded Stripe mode and payment reference before taking action. Missing references do not prove a customer was not charged." },
  delivery: { title: "Order delivery", description: "Email and POS tasks awaiting attention", units: "orders", icon: Mail,
    guidance: "Confirm acceptance in Resend or upload/import in the POS before considering a resend. A stale worker can still finish." },
  inventory: { title: "Inventory holds", description: "Expired or orphaned stock reservations", units: "reservations", icon: Package,
    guidance: "Review the linked checkout and processor state. Expiration or a missing checkout is not permission to release inventory." },
  coupons: { title: "Coupon holds", description: "Expired coupon capacity reservations", units: "holds", icon: Ticket,
    guidance: "Review the checkout and coupon redemption ledger before changing capacity. A held coupon is not proof of a failed payment." },
} as const;

const formatDate = (value: string | null) => value
  ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" }).format(new Date(value)) + " ET"
  : "Unknown";

const href = (view: OperationView, page = 1) => "/admin/commerce-operations?view=" + view + "&page=" + page;

function Unavailable() {
  return (
    <div role="alert" className="flex items-start gap-3 rounded-xl border border-amber-500/20 bg-amber-500/10 p-5 text-amber-100">
      <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
      <div><p className="font-semibold">Operations data is unavailable.</p>
        <p className="mt-1 text-sm text-amber-200/80">Refresh to try again. Unavailable data does not mean there are no issues.</p></div>
    </div>
  );
}

export default async function CommerceOperationsPage({ searchParams }: {
  searchParams: Promise<{ view?: string | string[]; page?: string | string[] }>;
}) {
  // Layout authorization alone is insufficient. Check the page and the
  // current tracked session/role before any cross-florist report query.
  const session = await getAdminSession();
  const userId = session.user.shopId || session.user.id;
  if (!userId || !/^[a-f0-9]{24}$/i.test(userId) || !session.user.sessionId || session.user.sessionRevoked) redirect("/login");
  let authorized: boolean;
  try {
    await connectToDB();
    const [admin, tracked] = await Promise.all([
      Shop.exists({ _id: userId, role: "admin" }).maxTimeMS(8000),
      ShopSession.exists({ shopId: userId, sessionId: session.user.sessionId, expiresAt: { $gt: new Date() } }).maxTimeMS(8000),
    ]);
    authorized = Boolean(admin && tracked);
  } catch {
    return <div className="space-y-4"><h1 className="text-3xl font-bold">Commerce Operations</h1><Unavailable /><RefreshOperations /></div>;
  }
  if (!authorized) redirect("/dashboard");

  const params = await searchParams;
  const view = parseOperationView(params.view);
  const page = parseOperationPage(params.page);
  const [data, jobHealth] = await Promise.all([
    readCommerceOperations(view, page).catch(() => null),
    readRecoveryJobHealth().catch(() => null),
  ]);
  const count = data?.counts[view] ?? 0;
  const lastPage = Math.max(1, Math.ceil(count / OPERATION_PAGE_SIZE));

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">Commerce Operations</h1>
          <p className="mt-2 text-sm text-slate-400">BloomWebsites recovery and delivery exceptions across florists.</p>
          {data && <p className="mt-2 text-xs text-slate-500">Checked {formatDate(data.checkedAt)} · Read-only</p>}
        </div>
        <RefreshOperations />
      </header>
      <RecoveryJobHealth health={jobHealth} />
      {!data ? <Unavailable /> : <>
        <nav aria-label="Operations categories" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {OPERATION_VIEWS.map(key => {
            const item = views[key];
            const Icon = item.icon;
            return (
              <Link key={key} prefetch={false} href={href(key)} aria-current={key === view ? "page" : undefined}
                className={`rounded-xl border p-4 transition ${key === view ? "border-violet-500/70 bg-violet-500/10" : "border-white/10 bg-white/[0.03] hover:bg-white/[0.06]"}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-200">{item.title}</span>
                  <Icon className="h-5 w-5 shrink-0 text-violet-400" />
                </div>
                <p className={`mt-3 text-3xl font-semibold tabular-nums ${data.counts[key] ? "text-amber-300" : "text-slate-200"}`}>{data.counts[key].toLocaleString("en-US")}</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">{item.description}</p>
              </Link>
            );
          })}
        </nav>
        <section className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
          <div className="border-b border-white/10 px-5 py-4">
            <h2 className="text-lg font-semibold text-white">{views[view].title}</h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-400">{views[view].guidance}</p>
            <p className="mt-2 text-xs text-slate-500">{count.toLocaleString("en-US")} {views[view].units} · Oldest first</p>
          </div>
          {data.rows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-400">
              {count === 0 ? "No records currently match this attention filter." : "No records on this page. Return to the first page."}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[800px] text-left text-sm">
                <thead className="bg-black/20 text-xs font-medium uppercase tracking-wide text-slate-400">
                  <tr><th scope="col" className="px-5 py-3">Florist / website</th><th scope="col" className="px-5 py-3">Reference</th><th scope="col" className="px-5 py-3">Attention needed</th><th scope="col" className="px-5 py-3">Record date (ET)</th></tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {data.rows.map(row => (
                    <tr key={row.id} className="align-top">
                      <td className="px-5 py-4">
                        <p className="font-semibold text-white">{row.shopName}</p>
                        <p className="mt-1 text-sm text-slate-400">{row.websiteName}</p>
                        <p className="mt-1 break-all text-xs text-slate-500">{row.websiteId}</p>
                      </td>
                      <td className="max-w-[220px] px-5 py-4">
                        <p className="break-all font-mono text-xs text-slate-200">{row.reference}</p>
                        {row.extraReference && <p className="mt-2 break-all font-mono text-xs text-slate-400">{row.extraReference}</p>}
                      </td>
                      <td className="min-w-[265px] px-5 py-4">
                        <p className="flex items-start gap-2 font-semibold text-amber-300"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{row.issue}</p>
                        <ul className="mt-2 space-y-1 break-words text-xs leading-relaxed text-slate-400">
                          {row.details.map((detail, index) => <li key={index}>{detail}</li>)}
                        </ul>
                      </td>
                      <td className="px-5 py-4 text-xs text-slate-300">{formatDate(row.attentionAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 px-5 py-4 text-sm text-slate-400">
            <span>Page {page} of {lastPage}{lastPage > OPERATION_MAX_PAGE ? " (first 1,000 pages available)" : ""}</span>
            <div className="flex gap-2">
              {page > 1 && <Link prefetch={false} href={href(view)} className="rounded-lg border border-white/10 px-3 py-2 hover:bg-white/5">First</Link>}
              {page > 1 && <Link prefetch={false} href={href(view, page - 1)} className="rounded-lg border border-white/10 px-3 py-2 hover:bg-white/5">Previous</Link>}
              {page < lastPage && page < OPERATION_MAX_PAGE && <Link prefetch={false} href={href(view, page + 1)} className="rounded-lg border border-white/10 px-3 py-2 hover:bg-white/5">Next</Link>}
            </div>
          </div>
        </section>
        <p className="text-xs leading-relaxed text-slate-500">Payment reference and paid-finalization grace: 2 minutes. Other unresolved payments and waiting delivery tasks: 15 minutes. Expired reservations include normal recovery backlog. Findings are not proof of payment failure, email delivery, or POS import. This exception view does not directly check external providers.</p>
      </>}
    </div>
  );
}
