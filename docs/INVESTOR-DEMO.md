# Investor & Partner Demo — Presenter Runbook

Aurora & Co. is a fictional three-location retailer/café that exists only inside this
deployment. It is loaded by a seed script, so every figure on screen is generated,
internally consistent, and reproducible: no licensed data, no client names, nothing
that needs to be blurred before a screen share.

The tenant is `a0da0000-0000-4000-8000-000000000001`. Sign in at
<http://localhost:5173> and the app opens on the POS terminal.

---

## 1. Before you present

```bash
npm run demo:seed      # wipes the demo tenant and rebuilds it (~6 s)
npm run demo:verify    # signs in and probes 148 API surfaces
npm run dev            # API on :3001, web on :5173
```

`demo:verify` must end with `145 pass · 3 operator-only · 0 fail`. The three
operator-only entries are platform consoles that refuse a merchant token by design
(§8). Anything else in the failure column means a screen will be empty, and the
script names which one.

Re-run the seed on the morning of the meeting. Dates are anchored to the day you
run it — "today" is today, and the 90 days of history sit behind it — so the
dashboard, the "vs last week" comparison and the labour rota all line up with the
calendar on the wall.

### Sign-in

All five accounts share the password `Aurora2026!`. Each also has a 4-digit POS PIN.

| Role | Email | PIN | Who they are |
|---|---|---|---|
| Owner | `owner@aurora.demo` | 8642 | Marisol Vega — sees everything, including margin and payroll |
| Store manager | `manager@aurora.demo` | 1357 | Devon Park — full operations, no platform settings |
| Senior cashier | `cashier@aurora.demo` | 2468 | Priya Raman — selling, customers, own timesheet |
| Barista | `barista@aurora.demo` | 3691 | Luca Moretti — café counter only |
| Service lead | `tech@aurora.demo` | 4826 | Sam Okafor — work orders, repairs, rentals |

Sign in as the **owner** for the main tour. Use the others for the role-based
segment in §6.

---

## 2. The 20-minute core tour

Seven stops. Each one answers a question an investor actually asks.

### Stop 1 — POS Terminal (`/pos`) — 3 min

The counter. Products, café modifiers, a weighed item, a basket, a card payment.

> "One terminal for a shop and a café. The same basket can hold a 28-dollar mug,
> a flat white with oat milk and a half-kilo of cheese sold by weight — modifiers,
> weighing and age-restricted lines all resolve in the same cart."

Do: add a coffee, choose a milk, add `Aged Cheddar` (weighed), take payment. Then
open the receipt.

### Stop 2 — Reports (`/reports`) — 4 min

This is the dashboard. It opens on 90 days of trade.

- **2,323 orders and $296,930 of revenue** — an average order of $127.82 — with
  $23,265 of tax collected and $3,041 of discounts given. Say it as "about 2,300
  orders and $297,000": today's trading shifts the last digit.
- **30 refunds** are reported separately rather than netted silently: refunded orders
  drop out of revenue and stay in the payment ledger, which is why the ledger shows
  2,352 captured payments against 2,323 counted sales. Expect that question.
- Top sellers: Oat Wool Throw ($48,608), Oak Serving Board, Stoneware Vase.
- Today's card compares against the *same weekday last week*, not a trailing seven
  days — the number a shopkeeper actually means.

> "This is not a mock-up chart. Ninety days of orders, line items, payments and
> refunds are in the database, and every tile is an aggregate over them."

Do: change the date range, then click through to Peak Hours.

### Stop 3 — Restaurant Ops (`/restaurant-ops`) — 3 min

The floor plan.

- 8 tables: AVAILABLE, OCCUPIED, RESERVED.
- **5 open tabs** — tonight's service, with deposits already taken on two of them.
- **5 live kitchen tickets** stacked in RECEIVED / PREPARING / READY, one flagged
  "Fire immediately — guest has a train", one with a birthday note.

> "The floor, the tabs and the kitchen are one state machine. Mark a ticket ready
> and the table's course moves with it."

### Stop 4 — Payments (`/payments`) — 2 min

- The full payment ledger: 2,352 captured payments, 30 refunds.
- Payouts, settlements and disputes, with chargeback reasons.
- Card terminals (`/terminal`) show reader health and last transaction.

> "Money in, money back out, and the reconciliation between them — the part of a
> POS that companies usually glue together from three vendors."

### Stop 5 — Inventory (`/inventory`) — 3 min

- **41 SKUs, 88 stock balances, 138 movements** across three locations.
- Low-stock and out-of-stock lines already flagged.
- Then **Reports → Dead Stock**: three frozen lines, worst is `AUR-GD-07 Heirloom
  Seed Tin` — 35 units, $350 of cost, $980 of retail, **155 days since the last
  sale**.

> "Buying the wrong thing is the most common way a small retailer loses money.
> This report finds it and suggests what to do — transfer, discount, or stop
> reordering."

### Stop 6 — Labour & Rota (`/labor`) — 3 min

- The week this page opens on: **122 hours worked, $3,607 of labour, $11,723 of
  sales, 30.8% labour, $96 of sales per labour hour.**
- Roster covers all seven days: Monday on a skeleton crew, the owner Tuesday to
  Friday, the senior cashier off Wednesdays.
- Payroll tab: per-person hours, overtime split at 40, tips passed through.

> "Labour is your second-biggest cost and the one most systems report badly. This
> compares wages with the sales they produced over exactly the same span — not a
> roster against last month's takings."

Note: this page reports **week-to-date**. On a Tuesday morning the hours are small
because most of the week has not happened yet, and the percentage moves as the week
fills in. That is deliberate — see §8.

### Stop 7 — Fiscalization (`/fiscalization`) — 2 min

- 45 sealed receipts with a hash chain, plus the device register.
- 38 jurisdictions modelled (US, EU, LATAM, APAC), each with its own signing rules.

> "Compliance is the reason POS companies cannot expand across borders. This is
> already modelled for 38 tax jurisdictions, with a tamper-evident receipt chain."

Close on **System** (`/system`) — uptime, queue depth, sync status, and the health
of the integrations.

---

## 3. The 45-minute deep tour

Add these in order. Each is one sentence of setup and one screen.

**Merchandise**

- **Catalog** — categories, brands, variants, modifier groups, price lists, and a
  product thumbnail per SKU.
- **Barcode Labels** — label sheets, PLU for the weighed lines, print preview.
- **Purchasing → Suppliers** — 5 suppliers, 6 purchase orders, one in transit.
- **Transfers** — stock moving warehouse → Hayes → Ferry, with a cycle count that
  found variances.

**Growth**

- **Customers** — purchase history, loyalty balance, and segments.
- **Loyalty Tiers** — "Aurora Circle": a point per dollar, 200 points is $20 back.
- **Predictive Analytics** — a 7-day revenue forecast with the reasoning shown.
  The banner says the language model is not configured; the forecast itself is
  statistical and works without it.
- **AI Copilot** — ask it a question about the tenant in plain English.

**Workforce**

- **Employees** — 5 staff, roles, commission rates, certifications.
- **Permissions** — 54 permissions across 3 roles. Sign in as the cashier
  afterwards to show the same product with a smaller sidebar.
- **Tip Pooling** — **$44.05 recorded today** across 7 tips (Luca $37.50 over 5,
  Priya $6.55 over 2), with pooling rules and distributions.
- **Kiosks & Displays** — the guest-facing kiosk and the kitchen display.

**Finance**

- **Accounting** — 33 expenses, 14 reconciliations, 72 ledger entries, P&L, tax
  report, and a COGS breakdown.
- **Report Builder** — build a report from saved sources without a developer.
- **Embedded Finance** (`/finance`) — capital offers, based on real trading history.

**Platform**

- **Online Storefront** (`/storefront`) — two live storefronts, one per location.
- **Delivery Channels** — DoorDash Drive, Uber Direct and an own-fleet rider pool.
- **Channel Sync** — Shopify and WooCommerce connected, BigCommerce showing a
  failed token refresh so the error path is visible.
- **Developer / Webhooks** — API keys, event subscriptions, delivery attempts.
- **Offline & Sync** — the offline queue and conflict resolution.
- **Enterprise** — regions, warehouses, and a multi-entity structure.

**Global**

- **Payment Rails** (`/rails`) — ACH, SEPA, Faster Payments, Pix, UPI.
- **Exchange Rates** (`/fx`) — live-shaped rate table with markup.
- **Franchise** — one franchise agreement with royalty accruals.
- **App Ecosystem** — installed apps and the marketplace.
- **Peer Benchmark** — how this tenant compares with its cohort.
- **Subscriptions & Pricing** — recurring billing and the plan matrix.
- **Compliance / Audit Log / Fraud** — RoPA, an immutable audit trail, and scored
  fraud alerts.

**Across the whole app**

- **17 languages**, including three right-to-left (Arabic, Hebrew, Farsi) — switch
  in the header and watch the layout mirror.
- **179 currencies** — the full ISO 4217 set — with the conversion source recorded.

---

## 4. Screens that need no login

Hand a phone or a second browser window to the audience. These are public routes
with no session:

| Route | What they see |
|---|---|
| `/shop/aurora-hayes` | The Hayes Valley storefront — menu, basket, pickup or delivery |
| `/shop/aurora-ferry` | The Ferry Building café storefront |
| `/pay/:token` | A hosted payment page for a real invoice |
| `/order/:token` | Order status for a guest |

For the pay link: **Payments → Payment Links**, then open either ACTIVE link —
`$96.00 Replacement vase` or `$540.00 Catering deposit`. Both are live rows in the
database, not screenshots.

---

## 5. The story to tell while they click

The demo is one merchant living a normal week:

1. **Monday** is quiet — a skeleton crew, one manager on the floor.
2. **Tuesday to Friday** the owner is behind the counter; the café and the shop
   trade in the same basket.
3. **Saturday** the market crowds arrive at the Ferry Building.
4. Along the way: three SKUs quietly stopped selling, two wholesale invoices are
   unpaid, one supplier delivery is late, and a catering deposit has been taken for
   a party that has not happened yet.

Every one of those facts is visible somewhere in the app, and each is the answer to
one screen. That is the pitch: the data is not a dashboard, it is a week of
decisions.

---

## 6. Role-based segment (5 minutes)

Sign out, sign in as someone else, and show that permissions are real rather than
decorative.

- **Cashier** (`cashier@aurora.demo`) — POS, orders, customers. No margin, no
  payroll, no settings. Try `/accounting`: the API refuses with 403, not just a
  hidden menu item.
- **Manager** (`manager@aurora.demo`) — full operations including purchasing and
  payroll, but not platform or billing settings.
- **Barista** (`barista@aurora.demo`) — café counter and their own timesheet.
- **Operator** (`/platform/login`) — the platform team's console. A merchant login
  is refused by design.

---

## 7. Reset and repair

| Situation | Command |
|---|---|
| Numbers look stale, or someone changed something | `npm run demo:seed` |
| Remove the demo tenant entirely | `npm run demo:seed -- --wipe` |
| Something looks empty | `npm run demo:verify` — it names the failing screen |
| Everything fails | check `npm run dev` is running, and `http://localhost:3001/api/health` |

The seed is **idempotent**: it deletes and rebuilds the demo tenant, so running it
twice gives the same result. It is **deterministic**: the same script run at the
same time of day writes an identical dataset, down to order numbers and line
items. The one thing that moves is today — trading is scaled to the hour the seed
ran, so a seed at 10 am writes a shorter day than one at 6 pm, and the 90-day
total lands in the low 2,300s either way. Everything before today is byte-identical
between runs. Read the screen rather than quoting this document for today's
numbers.

The seed refuses to run when `NODE_ENV=production` unless you pass
`ALLOW_PROD_DEMO_SEED=true`. Leave that guard in place: it creates an account with
a published password.

---

## 8. Honest footnotes

Say these before someone finds them. Each is a deliberate boundary, not a defect.

**Money is simulated.** No card is charged anywhere in this demo. Payment
providers are modelled — the ledger, refunds, disputes and payouts are real rows,
but the gateway is a simulator. Roadmap: live acquiring.

**Domains are reserved.** Emails end in `.demo`; storefront domains end in
`.example`. Both are reserved by RFC 2606 specifically so a demo can never send
mail or resolve a DNS name to somebody's real machine.

**The LLM is not connected.** Analytics and Copilot show "not configured" until an
API key is present. The forecast, anomaly detection and segments still work — they
are statistical, not generative — but the chat surfaces will say so plainly rather
than pretend.

**Three consoles refuse a merchant login.** `/slo`, `/security/overview` and
`/platform/overview` are operator-only and return 403 by design. `demo:verify`
counts them as "operator only", not as failures. If an investor clicks them from a
merchant session, the refusal is the feature.

**Labour percentages are period-to-date.** For a week that is still running, hours
and sales are both cut at the current minute. A partly-elapsed week reports the
percentage of the week so far, so on Monday morning the figure is volatile and by
Sunday night it is stable. Comparing a full week of rostered hours against three
days of takings would inflate the number several times over, which is what most
POS systems quietly do.

**Today's orders are truncated.** The current day stops at the moment the seed ran.
The dashboard's "vs yesterday" and "vs last week" comparisons therefore compare a
partial day with a whole one, and will read negative during trading hours. That is
correct arithmetic and a good talking point about why same-time-of-day comparisons
matter.

---

## 9. One-page cheat sheet

```
Sign in      http://localhost:5173      owner@aurora.demo / Aurora2026!
Reset        npm run demo:seed
Check        npm run demo:verify        expect 145 pass · 3 op · 0 fail
Storefront   http://localhost:5173/shop/aurora-hayes

90 days      2,323 orders · $296,930 · AOV $127.82
Top seller   Oat Wool Throw · $48,608
Labour       week-to-date 30.8% · $96.00 sales per labour hour
Dead stock   3 frozen SKUs · worst 155 days idle · $350 cost tied up
Tonight      5 open tabs · 5 live kitchen tickets · 8 tables
Tips today   $44.05 across 7 · Luca $37.50, Priya $6.55
Compliance   45 sealed receipts · 38 jurisdictions · hash-chained
Languages    17, including 3 right-to-left
```

Numbers marked "today" move with the clock. Everything else is stable across
re-seeds.
