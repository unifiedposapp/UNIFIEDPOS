# Unified POS - Comprehensive Manual of Use

Edition 1.2 - A Division of Glorified Technology Solution (GTS)

> This manual explains every part of Unified POS: signing in, selling at the register, managing products and stock, serving customers, running marketing and commerce, handling money and accounting, staffing, hardware, offline sync, reporting, artificial intelligence, compliance, multi-region enterprise, the developer platform, system health, settings, and platform administration. Read the section that matches the task in front of you, or work top to bottom for full onboarding.

## 1. Welcome to Unified POS

Unified POS is a complete Business Operating System for retail, restaurant and omnichannel merchants. One workspace brings together the cash register, inventory, purchasing, customers, loyalty, marketing, online commerce, payments, accounting, staffing, hardware, analytics and compliance.

### What you can do

- Sell in person at a fast touch register, take card, cash, gift card and stored-value payments, and print or email receipts.
- Manage products, variants, bundles and selection options across an unlimited catalog.
- Track stock across locations, batches, lots, serial numbers and expiry dates, and move inventory between sites.
- Build a customer 360 view, run loyalty and rewards, and launch targeted marketing campaigns.
- Take online orders, offer pickup and delivery, and connect sales channels and marketplaces.
- Reconcile accounting entries, manage employees, roles, permissions, time and labor.
- Pair printers, scanners, cash drawers and displays over USB, Serial or Bluetooth.
- Keep selling offline and sync automatically when the connection returns.
- Read reports, forecasts and AI recommendations, and act on them in one click.

### Who this manual is for

- Owners and administrators who configure the business and control access.
- Managers who oversee stock, staff, purchasing and reporting.
- Cashiers and servers who operate the register and fulfill orders.

> Note: Feature visibility depends on your role. If a menu or button described here is not visible to you, your administrator has scoped it to a different role.

## 2. Getting Started

### Signing in

1. Open the app in a modern browser. Chrome or Edge on a desktop is recommended for the full experience, including hardware pairing.
2. Enter your email and password on the Sign In page and choose Sign In. Every password box carries an eye at its end: choose it to read exactly what you have typed, choose it again to hide it. Nothing is ever revealed unless you ask - the dots are there to protect the screen from other people, not your own typing from you.
3. If you do not yet have an account, choose Create Account to register a new business. You will provide a business name, industry, currency, your name, email and a password. The first account becomes the Owner. Both the password and its confirmation can be revealed the same way, which is the quickest way to be sure the two boxes match before you submit.
4. If your company uses single sign-on (Okta, Microsoft Entra ID, Google Workspace and any other OIDC or SAML provider), Unified POS recognises your email domain on the Sign In page and routes you to your own identity provider. Your company password never passes through us, and your account is created automatically on first login inside your organization.
5. If you forget your password, choose Forgot Password. A secure reset link is emailed to you. Open the link, set a new password, and you will be returned to Sign In.

### Try before you buy

Unified POS is a subscription service. The **Pricing** page in the footer lists every plan (Starter, Growth, Scale, Enterprise) with its monthly price, trial length and included features, and every plan starts with a free trial - no card is required to open a store. When the trial ends, your tenant moves to a short grace window before it is suspended; a single recorded payment restores it and extends the paid-through date. Section 35 describes how the platform team manages that lifecycle on your behalf.

> Security: For your protection the password reset link is only ever sent by email. It is never displayed on screen in a production deployment.

### Understanding the layout

- Left navigation sidebar: all modules, grouped by area, with your profile and sign-out at the bottom and the legal and manual links in the footer.
- Top bar: search, notifications bell with an unread badge, language selector, and quick actions.
- Main area: the selected module.
- Footer: Privacy, Terms, Cookies, Accessibility, Refunds and the one-click User Manual download.

### Choosing your language and region

Use the language selector in the top bar to switch the interface language. Seventeen languages ship today, **each fully translated across the whole interface** (not just the sidebar): English, Spanish, French, German, Portuguese, Arabic, Simplified Chinese, Hindi, Turkish, Japanese, Korean, Vietnamese, Indonesian, Thai, Swahili, Hebrew and Persian. Arabic, Hebrew and Persian flip the entire shell to right-to-left reading - sidebar, tables, forms and navigation all mirror automatically - and dates and numbers are formatted for each language's own conventions. A continuous-integration check enforces that no language silently drops back to English, so every locale stays complete. Set your business country, address, tax rate and currency in Settings. Unified POS supports businesses in every nation and every ISO 4217 currency.

### The demo environment

A fresh installation seeds a demo business with sample products, an owner, a manager and a cashier so you can explore safely. Replace or remove demo data before going live, and change the seeded passwords immediately.

## 3. Dashboard and Overview

The Overview page is your command center. It shows today's sales, order count, average order value, top products, recent activity and health indicators.

- Use the date range control to compare periods.
- Cards link through to the relevant module for deeper analysis.
- Alerts surface low stock, pending purchasing, staffing gaps and system notices.

## 4. Selling at the Register (POS)

The Register is the heart of the system, built for speed and accuracy.

### Starting a sale

1. Open the POS page and select the active register and location if prompted.
2. Tap or search products to add them to the cart. Use the category grid, the search box, or a barcode scanner.
3. Adjust quantities, add notes or modifiers, and apply line discounts where allowed.
4. Review the running subtotal, discounts, tax and total in the totals panel.

### Product selection types

- Simple products add directly to the cart.
- Variant products prompt for options such as size or color.
- Selection or bundle products prompt for included choices, with pricing rules applied automatically.
- Weighed and open-price items let you enter a quantity or a price at the point of sale.

### Discounts and promotions

- Apply an item-level discount or an order-level discount.
- Enter a promotion or coupon code to apply automatic rules.
- Price changes and discounts are recorded in the audit log for accountability.

### Taking payment

1. Choose Take Payment.
2. Select one or more tender types: Cash, Card, Gift Card, Store Credit, or a connected gateway.
3. For cash, enter the amount tendered; the change due is calculated for you and can trigger the cash drawer.
4. For card, follow the connected terminal or gateway prompts, or use the built-in simulator in non-production setups.
5. Split payments across multiple tenders are supported; the sale completes when the balance reaches zero.

### Receipts

After a sale the receipt screen offers a **Deliver receipt** panel with five ways to hand the customer their receipt, matching the modern POS standard:

- **Print** — send to a paired thermal printer (ESC/POS), or use Register Printer / Print Receipt for a browser or PDF copy.
- **Email** — enter the customer's email (or use the one on file) and the receipt is emailed as a formatted HTML copy. Requires a transactional email provider (Resend, SendGrid or SMTP) to be configured; if none is set the screen tells you nothing was sent.
- **Text (SMS)** — enter the customer's mobile number and they receive a short summary with a link to view the full receipt. Requires Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER); if unset the screen reports that no SMS provider is configured.
- **QR / digital e-receipt** — generate a signed, login-free link and QR code the customer can scan to view and print their own receipt online (valid 30 days). The digital copy shows customer details only — never merchant cost or verification lines.
- **No receipt** — decline a receipt and return to the register.

You can also:

- Reprint any receipt later from the Orders module.
- Customize the receipt footer message, logo and currency in Settings.

### Holding, parking and recalling orders

- Hold a sale to serve another customer, then recall it later.
- Held orders are listed and can be resumed or discarded.

### Cash drawer and shifts

- Open a register session at the start of a shift with a starting float.
- The drawer kicks automatically on cash sales when auto-open is enabled.
- Close the session at the end of the shift to record the expected versus counted cash and the variance.

- Held and parked tickets belong to the cashier who parked them. Another cashier on
  another register cannot recall your tickets; a manager can see all of them.

### Your personal register PIN

Every cashier has their own 4-8 digit register code, separate from the password used
to sign in. It exists so that a drawer you are responsible for stays yours:

1. Go to Registers and set your PIN in the "My Register PIN" card. Repeated codes
   (1111) and straight runs (1234) are refused. A cashier without a PIN cannot open
   a register - there would be nothing to lock it with.
2. Change it whenever you like; you must enter the current PIN to replace it, so a
   colleague standing at an unlocked screen cannot quietly take over your code.
3. Forgotten it? A manager or owner can clear it, and you then choose a new one,
   which also releases your locked drawer.

The eye toggle works here too, but only on the two boxes where you are *creating* a
PIN, where checking your typing prevents a second trip through this form. Entering an
existing PIN - the **Your PIN** unlock box on this page and the PIN pad on the locked
POS screen - stays masked by design: those codes are typed on an open shop floor with
customers standing behind you, and a reveal button there would be an invitation to
shoulder-surfing rather than a convenience.

### Locking the register when you step away

- Tap "Lock register" in the POS header (or Lock Register on the Registers page).
  The screen is replaced by a PIN pad, your basket stays exactly where it is, and
  the drawer stays open.
- Nobody else can get in: only your own PIN unlocks your own drawer, and while it is
  locked the server refuses sales, discounts, holds, refunds, voids and cash moves
  on that register.
- You can also simply walk away. An unattended register locks itself after the
  manager's auto-lock window (default 5 minutes) has passed with no typing,
  tapping or scanning.
- Five wrong PIN guesses freeze the PIN for five minutes as a brute-force guard.
- End of shift is different from stepping away: unlock your drawer, then Close
  Register to count the cash and record the variance.
- Managers see every open drawer on the floor (who holds it, whether it is locked,
  how often it has been locked) and can force unlock or force close one when a
  cashier is genuinely unavailable. Both actions are written to the audit log.

### Guest orders and quotes

- Create a guest order for walk-in or phone customers without a customer profile.
- Convert a quote into a sale when the customer confirms.

## 5. Orders and Fulfillment

The Orders module lists every sale and its lifecycle.

- Filter by status, channel, location, register and date.
- Open an order to see items, payments, discounts, tax, customer and fulfillment.
- Complete, cancel, void or refund an order.
- Issue partial or full refunds and returns; refund actions are audited.
- Handle disputes and chargebacks through the connected payment provider.

### Fulfillment methods

- In-store pickup: mark items ready and record the pickup.
- Local delivery: assign a courier, track status and capture proof of delivery.
- Shipping: generate packages and labels through connected providers.

## 6. Products and Catalog

The Catalog is where you author what you sell.

### Creating a product

1. Open Catalog and choose New Product.
2. Enter a name, description, category and tags.
3. Set pricing: standard price, cost, compare-at price and tax class.
4. Choose the product type: Simple, Variant, Selection or Bundle, Weighed, or Open Price.
5. Add images and media from the Media Library.
6. Save. The product becomes available to the register immediately.

### Variants and options

- Define option axes such as Size and Color.
- Generate variant combinations, each with its own SKU, price and stock.
- The register prompts for options when a variant product is sold.

### Categories and organization

- Group products into categories and subcategories for fast register navigation.
- Use tags and collections for cross-cutting groupings and promotions.

### Media library

- Upload logos, product photos and brand assets.
- Assets are reused on receipts, the online store and marketing materials.

## 7. Inventory Management

Inventory keeps stock counts accurate across every location.

### Stock levels

- See on-hand, committed, available and reorder points per product per location.
- Low-stock alerts highlight items that have reached their reorder point.

### Adjustments

- Record stock adjustments for shrinkage, damage, counts and corrections, each with a reason code.
- Every adjustment is time-stamped and attributable.

### Batches, lots, serials and expiry

- Track inventory by batch or lot for recall precision.
- Record serial numbers for high-value or warranty items.
- Track expiration dates and receive alerts before items expire.

### Transfers

- Move stock between locations with a transfer order.
- Track the transfer from requested to in-transit to received, adjusting both sites automatically.

### Stock counts

- Run a cycle count or a full physical inventory.
- Enter counted quantities; the system posts the variance as an adjustment.

### Automatic availability sync

A product's "in stock" switch is kept honest automatically, so the shop never advertises what is not on the shelf.

- Sellability is derived from live stock across every location: net sellable (on-hand minus what is already reserved) above zero means available, zero or below means hidden. Only the `availableForSale` flag moves - nothing is ever deleted - so history and re-listing stay intact.
- The register, barcode scans and the online storefront all read that flag, so an out-of-stock line drops out of every selling surface on its own and reappears the moment a receipt, transfer or count replenishes it. Services, digital goods, gift cards and non-stock items are never auto-hidden, and any product you have told not to track inventory keeps its manual setting.
- Control it in **Settings > Alerts** with **Auto-sync availability with stock** (on by default); turn it off to list and delist purely by hand.
- To realign everything at once - after a migration or a messy count - use **Reconcile** on the Inventory page. It recomputes every product across all locations and reports how many came back in stock and how many went out; owners, admins and managers can run it.

## 8. Purchasing and Suppliers

Purchasing replenishes stock efficiently and keeps supplier records complete.

- Maintain suppliers with contact details, terms and lead times.
- Create purchase orders from low-stock suggestions or manually.
- Receive purchase orders fully or partially; received quantities update inventory and cost.
- Track purchase order status from draft to sent to partially received to closed.
- Record supplier invoices and match them to receipts for accounting.

## 9. Customers

The Customers module builds a 360-degree view of each person or company.

- Add customers with contact details, addresses, tax status and notes.
- View lifetime spend, visit frequency, average order value and recency.
- See full purchase history, returns, loyalty balance and stored value.
- Segment customers by behavior, value and preferences for targeted marketing.
- Manage consent and communication preferences for privacy compliance.

## 10. Loyalty and Rewards

Loyalty turns first-time buyers into regulars.

- Create loyalty programs with earn and burn rules.
- Award points on purchases and redeem them at the register.
- Issue and track rewards, tiers and member benefits.
- Sell and top up gift cards and stored-value accounts; balances are tracked with a full ledger.
- View loyalty transactions per customer for transparency.

## 11. Marketing

Marketing helps you reach the right customers with the right offer.

### Campaigns and segments

- Build segments from customer behavior, value and attributes.
- Create campaigns targeting a segment with a message and an offer.
- Track delivery, opens, redemptions and revenue attributed to each campaign.

### RFM analysis

- Recency, Frequency and Monetary analysis scores customers automatically.
- Use RFM segments such as champions, loyal, at-risk and hibernating to tailor outreach.

### Automation

- Trigger messages on events such as birthdays, win-back windows and low engagement.
- Schedule campaigns and review performance in Reports.

## 12. Commerce Hub

The Commerce Hub unifies online and in-person selling.

- Manage sales channels and connected marketplaces.
- Accept online orders into the same inventory and fulfillment flows as in-store sales.
- Offer pickup, delivery and shipping options with live availability.
- Keep omnichannel inventory in sync so you never oversell (see Automatic availability sync, section 7).
- Publish products to connected channels and map categories and pricing.

## 13. Restaurant Operations

For food and beverage venues, Restaurant mode adds floor and kitchen workflows.

- Manage tables, floors and seating, and open tabs per table.
- Send orders to kitchen display screens or preparation stations.
- Track course firing, prep status and service timing.
- Split bills by seat, item or amount, and merge or transfer tabs.
- Manage menus, modifiers, recipes and ingredient-level stock.

### 13.1 Colour-coded floor plan

The Floor Plan gives every dining table its own full-colour identity so staff can read the room at a glance:

- Each table is shown as a rich, saturated colour card. By default the colour is assigned automatically from the table number (spread so consecutive tables never share a hue), and you can override it with any of twelve named colours — Rose, Amber, Emerald, Sky, Violet, Fuchsia, Lime, Cyan, Teal, Indigo, Orange and Pink — from the **Colour** selector on the card or when creating the table.
- A table **deepens its shade when it is busy** (Occupied or Reserved), so hue tells you *which* table it is while colour intensity tells you *how* it is doing.
- A separate status badge still carries the live state — Available, Occupied, Reserved or Dirty — independent of the table's own colour, and the summary strip at the top counts each state across the venue.
- Grouping: when tables belong to sections (for example Patio, Main Hall), the floor plan groups them under each section heading; otherwise all tables appear under a single view.

## 14. Payments, Payment Links and Gateways

- Take in-person and online payments through connected gateways.
- Configure a payment provider and, where available, a card terminal.
- Create payment links and send them to customers to pay remotely.
- View settlements and payouts, and reconcile them against your bank.
- Handle refunds, voids, disputes and chargebacks from the Payments module.
- In non-production setups a simulator allows full end-to-end testing without live charges.

> For the deeper acquiring workflow — Level 2/3 interchange, stored-card mandates, fee programs, benefit tenders, disputes and pre-dispute alerts, payout scheduling, acquirer routing, onboarding, terminal fleet and channel-partner residuals — see **§37 Payments Operations**.

> Security: Card data is handled by your connected, compliant payment provider. Unified POS does not store full card numbers.

## 15. Accounting

Accounting keeps your books aligned with operations.

- Post sales, refunds, payouts and purchases to accounting entries.
- Map accounts and tax codes to your chart of accounts.
- Reconcile entries against statements and resolve discrepancies.
- Export entries and reports for your accountant or external system.
- Connect an accounting integration from the Developer Platform for automated sync.

## 16. Employees, Roles and Permissions

Staffing controls who can do what, and tracks time and labor cost.

### Employees

- Add employees with contact details, position, department, pay rates and location assignments.
- Deactivate employees to end access without deleting history.

### Roles and permissions

- Define roles such as Owner, Admin, Manager and Cashier.
- Grant or restrict permissions per module and per action.
- Assign roles to employees; the interface adapts to each person's permissions.

### Time and labor

- Record clock-in and clock-out time entries per employee.
- Review hours, breaks and labor cost against sales.
- Use labor optimization recommendations from the AI module for scheduling.

## 17. Registers and Devices

### Registers

- Create registers for each physical or virtual point of sale.
- Assign registers to locations and open or close sessions.
- Monitor register status and activity.
- Each register is held by exactly one cashier at a time. The list shows whether a
  drawer is free, yours, or in use by a colleague, and a register already being
  used cannot be opened a second time by anyone else.
- Set your own register PIN here ("My Register PIN"), lock or unlock your drawer, and
  choose how many minutes of inactivity trigger an automatic lock (managers only;
  choose "Never (disabled)" to turn auto-lock off).
- Managers see an "Open Drawers" console: who holds each register, whether it is
  locked and how often it has been locked, with force unlock, force close and PIN
  reset - every one of them recorded in the audit log.

### Device registry

- Register POS terminals, mobile devices, kiosks, kitchen displays and printers.
- Track each device's status, location, last heartbeat and configuration version.
- Retire devices to revoke their credentials.

### Pairing hardware (printers, scanners, drawers, displays)

Open Register Hardware. The page automatically detects your system and lists the transports your browser supports: Web Serial for USB and serial, WebUSB, and Web Bluetooth.

- Auto-detect and connect: reconnects to previously paired devices with no prompts.
- Pair USB or Serial, Pair WebUSB, or Pair Bluetooth: first-time pairing uses the browser's device chooser once; after that the device is remembered and reconnects automatically.
- Every already-granted device appears in the Paired Devices list and is classified as a printer, scanner, cash drawer, display or scale, so nothing goes missing.
- Test Print sends a sample receipt; Open Cash Drawer sends a drawer kick.
- Arm Scanner enables keyboard-wedge barcode scanning, which works with both USB-HID and Bluetooth scanners.

> Requirements: Real device pairing needs Chrome or Edge on a desktop over HTTPS or localhost. Firefox and Safari do not implement these device APIs, so the app falls back to a console simulator and nothing breaks.

### Receipt printer settings

- Set the baud rate, paper width (58mm or 80mm), receipt currency and symbol.
- Choose the cash drawer pin and whether to auto-open on cash sales and auto-print after checkout.

## 18. Offline Mode and Sync

Unified POS keeps selling when the network drops.

- Transactions are queued securely on the device while offline.
- When connectivity returns, the queue flushes automatically in the background, even if the tab was closed.
- Sync is idempotent: each transaction is de-duplicated so nothing is double-counted.
- The Sync page shows the queue, per-device status and a full sync history with sequence numbers and outcomes.

## 19. Reports and Analytics

Reports turn activity into decisions.

- Sales reports by period, product, category, location, register and employee.
- Inventory reports for stock valuation, movement, shrinkage and aging.
- Customer and loyalty reports for retention and lifetime value.
- Marketing campaign performance and attribution.
- Accounting summaries and tax reports.
- Export reports for offline analysis or sharing.

## 20. AI Insights, Forecasting and Copilot

Artificial intelligence is built in to help you act, not just observe.

- AI Insights surfaces anomalies, trends and opportunities in plain language.
- Forecasting projects demand and sales so you can stock and staff appropriately.
- Reorder recommendations suggest what to purchase and when.
- Labor optimization recommends schedules aligned to predicted demand.
- The Copilot answers natural-language questions about your business and proposes next steps, with a concise summary of what changed and what to do.

## 21. Notifications

- The bell in the top bar shows unread notifications with a badge.
- Receive alerts for low stock, system events, marketing triggers and order activity.
- Manage notification preferences per channel and per event type.
- Where the platform has Web Push keys configured, supported browsers and devices can be subscribed to receive alerts even when the tab is closed; without them the in-app bell and email channels still work.

## 22. Compliance Center

The Compliance Center helps you meet legal and privacy obligations.

- Record and manage customer consent for cookies and communications.
- Honor data-subject requests: export personal data and submit deletion requests.
- Maintain compliance records and evidence for audits.
- Review privacy policies, terms, cookie policy, accessibility statement, refund policy and the data processing agreement.

## 23. Enterprise and Multi-Region

For organizations operating across sites and countries.

- Manage multiple locations and warehouses under one organization.
- Provision and monitor global regions for data residency and performance.
- Assign locations to regions and track coverage.
- Apply consistent policies while allowing local tax, currency and language settings.
- Live updates (orders, stock, notifications) follow you across every app replica: events fan out through the database, so a multi-region, multi-instance deployment behaves like one screen.

## 24. Developer Platform

Extend and integrate Unified POS.

- Generate API keys (public and secret) to call the platform programmatically.
- Register OAuth applications for secure third-party access.
- Configure webhooks to receive real-time events, with signature verification.
- Explore a catalog of integrations across payments, accounting, commerce, delivery and marketing, and connect the ones you need.
- Use the sandbox and API documentation to build and test safely.

## 25. System and Observability

Keep the platform healthy and observable.

- View health, readiness and runtime metrics.
- Monitor non-functional requirements such as latency and error rates.
- **SLO & Error Budget** tab: the measured service levels, the error budget remaining on each objective, burn-rate alerts while they are firing, outside-in probe evidence, recorded incidents and the SLA credits the system proposes. Section 36 explains how to read it.
- Manage backups and disaster-recovery posture.
- Review the audit log of sensitive actions for security and accountability.

## 26. Settings

Settings configure how the system looks and behaves for your business.

- Business profile: name, industry, address, phone, email and website.
- Branding: logo, favicon, cover graphics, brand colors and tagline, uploaded as media.
- Localization: country, language, time zone, currency and tax rate. The currency picker is the full searchable ISO 4217 catalog (see 32.11), so any legal tender, unit of account or metal can be selected.
- Receipts: footer message, paper width and printer behavior.
- Alerts: low-stock thresholds and notification preferences.
- Security: change passwords and review active sessions.
- Single Sign-On: connect your company directory (OIDC or SAML 2.0), decide which email domains sign in through it, and let staff accounts provision themselves on first login. Secrets are stored write-only and encrypted. See section 32.13.

> Tip: Branding and receipt changes take effect immediately across the register, receipts and the online store.

## 27. Security and Privacy

- Multi-tenant isolation ensures your data is separated from every other business.
- Passwords are hashed; sensitive credentials at rest are encrypted.
- Anything secret you type arrives masked, with an eye you can press to check your own
  typing - for sign-in passwords, new passwords, integration keys and webhook signing
  secrets alike. Revealing is always your choice, never the default, and never available
  for a PIN that only authenticates an already-locked register.
- Role-based access control and rate limiting protect against abuse.
- **Adaptive network defense**: per-address telemetry and anomaly detection set each address's request ceiling while the platform is under load, and refusals carry a `Retry-After` the app honours with backoff. The Fraud page's **Network defense** tab shows the policy actually in force, and section 36 explains the whole layer.
- Each cashier's register drawer is protected by their own individual PIN: a locked
  register accepts no sale, refund or cash movement until its owner unlocks it, and
  repeated wrong guesses temporarily freeze the PIN.
- Sessions use secure cookies; audit logging records sensitive actions.
- A session ends the moment it should, not when its clock runs out. Signing out, changing or
  resetting your password, or an owner deactivating an account invalidates every token already
  issued for it - including one that was still weeks from expiring, and including the ones held by
  that person's other devices. Signing out at the counter therefore also signs the account out
  elsewhere, which is the point when a session has gone somewhere it should not have. A token with
  no account identity behind it, no expiry, or one minted for machine-to-machine use is never
  accepted as a staff sign-in.
- If you work for more than one business, the app will not guess which one you meant. A request
  that carries no organization context is refused with an explicit *organization context
  required* error rather than quietly acting on the wrong tenant's data.
- You own your data. Export or request deletion at any time from the Compliance Center.

## 28. Troubleshooting and FAQ

### The register will not connect to my printer

- Confirm you are using Chrome or Edge on a desktop, over HTTPS or localhost.
- On Register Hardware, check that the transport chip for your connection type is available.
- Choose the correct Pair button, select the printer in the browser chooser, and confirm the baud rate and paper width.
- Use Test Print to verify. If nothing prints, check the printer's power, cable and paper.

### A page appears blank

- Refresh the browser. If it persists, sign out and back in.
- Confirm your session has not expired and that your role grants access to that module.

### Payments fail

- Verify the payment provider is configured and reachable.
- In non-production setups, confirm whether the simulator is active.
- Check the Payments module and audit log for the specific error.
- A charge refused as a **currency mismatch** means the order was raised in a different currency
  than the one presented. Nothing was collected: void or refund the attempt and take payment
  again in the order's own currency (section 32.15).
- If a capture reports a **balance due**, the order is still open on purpose. Collect the
  remainder by another method instead of re-capturing the same authorisation (section 34.8).

### Data is not syncing

- Open the Sync page to see the queue and last outcome per device.
- Confirm connectivity; the queue flushes automatically when you are back online.

### I forgot my password

- Use Forgot Password on the Sign In page. The reset link is sent to your email.

## 29. Keyboard and Speed Tips

- Use the search box to jump to any product fast; barcode scanners type into it automatically.
- Arm the scanner on the Hardware page for continuous scanning during a shift.
- Learn the common register actions: add item, discount, hold, recall, take payment and print.
- Keep the register session open for the whole shift to maintain accurate cash tracking.

## 30. Roles at a Glance

- Owner: full access, including billing, enterprise, developer platform and destructive actions.
- Admin: broad operational access across modules, staff and settings.
- Manager: day-to-day operations, purchasing, inventory, reporting and staff scheduling.
- Cashier: register operations, order taking and basic customer lookup.
- Super Admin (platform only): the Unified POS operator's account. Sees every tenant across the platform, assigns plans, records payments, and drives the account lifecycle from the Admin Portal described in section 34. Store staff never hold this role, and it can never be granted from inside a tenant.

> Access is fully configurable. Your organization can tailor each role's permissions per module and action.

## 31. Glossary

- Register: a point of sale, physical or virtual, where sales are rung up.
- Session or Shift: an opened-to-closed period on a register with a cash float and variance.
- Tender: a payment method applied to a sale.
- Stored Value: gift cards and store credit balances tracked with a ledger.
- SKU: a unique identifier for a sellable item or variant.
- Batch or Lot: a group of stock tracked together for recalls and expiry.
- RFM: Recency, Frequency, Monetary - a customer value scoring model.
- Omnichannel: unified selling across in-person, online and marketplace channels.
- Idempotent Sync: de-duplicated offline sync so transactions are never double-counted.
- Web Serial, WebUSB, Web Bluetooth: browser APIs for connecting physical devices.
- Fiscalisation: a government requirement that every receipt be signed, numbered and (in most regimes) reported.
- Seal: the cryptographic signature and chain link that makes a fiscal document tamper-evident.
- Settlement rail: the local clearing network a payment travels (SEPA Instant, PIX, ACH, UPI, M-Pesa and so on).
- Reconciliation: matching what the acquirer paid out against what the register recorded.
- Mandate: a signed, time-limited, ceiling-capped authorisation a shopping agent presents at checkout.
- Fencing token: the (epoch, sequence) pair that lets a store reject writes from a deposed leader.
- Royalty base: agreed revenue after exclusions, which is what a franchise royalty is actually charged on.
- Elimination: removing intercompany sales when consolidating a franchise network, because the network did not sell to itself.
- k-anonymity: a privacy rule that hides any statistic drawn from fewer than k comparable stores.
- Dunning ladder: the scheduled retry sequence (1, 3, 7, 14, 21 days) applied when a subscription payment fails.
- MRR: Monthly Recurring Revenue - subscription income normalised to a monthly figure.
- Proration: a partial-period charge or credit when a subscription changes mid-cycle.
- OIDC / SAML: the two federation protocols an enterprise identity provider speaks; Unified POS supports both.
- SCIM: the protocol a directory uses to create, update and deactivate user accounts automatically.
- Just-in-time provisioning: a staff account created inside your organization the moment the identity provider vouches for them at first login.
- Tenant: a single business (Organization) signed up on the Unified POS platform.
- Platform Plan: the SaaS tier a tenant buys from Unified POS (Starter, Growth, Scale, Enterprise). Kept separate from SubscriptionPlan, which is how a merchant bills its own customers.
- Paid-through date: the day a tenant's current PlatformPayment coverage runs out (currentPeriodEnd).
- Grace window: the short period (default 7 days) after the paid-through date before the scheduler auto-suspends a tenant, so a slow bank transfer does not close a shop.
- Archive vs. Purge: archiving is a recoverable soft-delete a Super Admin can reinstate; purging is a permanent, cascade-deleting hard removal guarded by a typed confirmation of the exact tenant name.

## 32. Global Expansion Modules

Thirteen modules exist for one reason: a business that crosses a border - a second country, a second store, a franchisee, a buying agent, a partner app - normally needs a second system. Here it needs a second tick box. Each one is described below with where to find it in the navigation.

### 32.1 Fiscalisation and e-invoicing

**Where: Fiscal.**

Unified POS ships 38 country regimes - TSE in Germany, SdI in Italy, ZATCA Phase 2 in Saudi Arabia, eTIMS in Kenya, NFC-e in Brazil, CFDI in Mexico, GST e-invoicing in India, KSeF in Poland, Egypt's ETA, Japan's Qualified Invoice System, Vietnam, the Philippines, South Korea, Türkiye, Pakistan, Bangladesh, Ghana, Morocco, Uganda and Rwanda - plus a no-fiscalisation profile for markets such as the US and UK.

- Every sealed document carries a sequence number, a digest of its content and a link to the previous document, so editing an old receipt breaks the chain and says so.
- **Verify chain** re-walks the documents and reports the first break, which is what an auditor asks for.
- Missing receipt numbers are listed rather than silently accepted; each regime keeps its own document numbering prefix and retention period.
- Where the regime requires a QR or TLV block (ZATCA, eTIMS, SAT, FATOORA), it is generated on the receipt.
- Reporting is queued, retried with back-off and shown with its last outcome. When a country needs a hardware or partner bridge, the Fiscal page tells you which single setting is missing instead of failing at the register.

### 32.2 Local payment rails and settlement

**Where: Rails.**

- Validates the identifier the local rail actually demands: IBAN check digits, US routing numbers, UK sort codes, Mexican CLABE, Brazilian CPF/CNPJ, Indian IFSC and UPI addresses, Nigerian NUBAN, Australian BSB, South African till numbers and international MSISDNs. A mistyped digit is caught before money moves, with the reason.
- Chooses the cheapest workable rail for a payout (instant, standard or wire) using each network's ceiling and fee, and shows what the choice costs.
- **Settlement reconciliation** compares the acquirer's statement against your own captured sales line by line, classifying every difference as amount, fee, timing or unmatched, and publishes a batch health score so a slow day is visible immediately.

### 32.3 Agentic back-office

**Where: Global > Buying Agent.**

The planner forecasts demand per item, then works out the reorder point from lead time, review period and a chosen service level, with safety stock, pack sizes and supplier minimums respected.

- Guardrails are yours: a maximum spend, a maximum number of lines, and suppliers you have blocked. The plan trims the least urgent lines to fit and tells you what was deferred.
- Urgency is scored, so the line that runs dry first is at the top of the list.
- Approved lines become draft purchase orders. **Nothing is sent to a supplier until a human approves it** - the agent drafts, you decide.
- **Draft a replenishment plan** shows its progress on the button and then brings the resulting draft into view. When the answer is "nothing to order", the draft says so in plain words - how many SKUs were checked and why none of them needed buying - instead of leaving you with an empty table. A draft with no lines has nothing to approve, so only **Discard** is offered, and it is not counted as work waiting for you.

### 32.4 Vertical solutions

**Where: Verticals.**

Fourteen trade packs - grocery, pharmacy, fashion, hardware, auto repair, salon, quick service, liquor, electronics, bakery, wholesale, rental, pet care and clinic - each add the fields, menu entries and register behaviour that trade needs. Enabling a pack applies it to your location; disabling it removes what it added without touching your sales history.

### 32.5 Embedded finance

**Where: Finance.**

- Underwriting reads only your own trading history - months trading, sales stability, refund and chargeback rates, dormant days and settlement freshness - and returns a score, a risk band, a suggested limit, the reasons for any decline and a term sheet per available duration.
- Each facility has a real amortisation schedule and a daily sweep that takes a fixed percentage of net sales, capped, oldest instalment first. Any leftover is reported rather than applied twice.
- This is a ledger of a credit facility with its repayment maths; funds move only through the payment rails you have already configured.

### 32.6 Agentic commerce

**Where: Agent Storefront.**

Buying agents can already read your shop; now they can pay for it safely.

- The catalogue is published as JSON-LD (schema.org Product and Offer) so an agent can price and stock-check without scraping.
- `/.well-known/unifiedpos` and `/.well-known/unifiedpos/{merchantId}` declare your endpoints, mandate rules and accepted payment methods before an agent authenticates.
- A **mandate** is a signed authorisation with a ceiling amount, a lifetime, per-line price guards and a nonce. Checkout verifies the signature, the window, the currency, stock, the agent-sellable flag and the ceiling, and refuses with a specific code so the agent can correct one line instead of losing the sale.

### 32.7 Store mesh

**Where: Mesh.**

A store is a terminal, a tablet, a kitchen display and a kiosk writing to the same stock count.

- The leader is elected deterministically from live devices (role, then operator priority, then most recent heartbeat, then id), so every device reaches the same answer.
- The leader holds a lease. Every write carries its epoch and sequence, which is what fences off the classic failure: a partitioned ex-leader coming back and overwriting committed state. A write claiming an epoch the store never granted is refused for the same reason.
- Concurrent stock edits are merged as deltas rather than overwriting each other; absolute values fall back to last-writer-wins with a deterministic tie-break.
- The page shows health as healthy, degraded or isolated, with the lease countdown and which devices are unreachable.

### 32.8 Franchise and multi-entity

**Where: Franchise.**

- Royalty agreements support flat percentage, banded, per-unit and fixed models, agreed exclusions (VAT, tips, gift-card redemption) and a monthly minimum. Each calculation is printed as the steps that produced it, so a franchisee can audit a statement without asking you for a spreadsheet.
- Stock moved between entities is priced cost-plus-markup with freight, so the sending entity recognises its margin and the receiving one carries a real cost.
- The consolidated P&L converts every entity's results into the consolidation currency using your stored exchange rates before summing (see 32.11), then eliminates intercompany sales and their matching cost, showing the unrealised profit still sitting in a franchisee's stock. An entity whose rate is missing or stale is flagged rather than silently mis-summed. Unpaid royalties are aged.

### 32.9 Ecosystem: apps and custom fields

**Where: Apps.**

- Eleven partner and first-party apps are listed with exactly the scopes they need. Installing shows the riskiest thing the grant can do; a high-risk grant needs an explicit acknowledgement before it is issued.
- The API token is shown once. It can be rotated or revoked per installation, verified, and its scopes narrowed later without reinstalling.
- Custom fields add the columns your trade needs - cut length, batch number, stylist note - to orders, customers or products. Values are typed and validated at the edge, so a number field never quietly accepts "yes".

#### Paid add-ons and entitlements

Many ecosystem apps are free; the more capable ones are **paid add-ons**. A price is only real while the add-on is *entitled* - a subscription, an open trial or a one-time purchase - so an integration stops working the moment you stop paying, even though its API token may still exist.

- **Three billing modes.** *Recurring* (a monthly or yearly subscription, e.g. E-commerce Sync, Loyalty Plus, Workforce, Procurement, Agent Storefront), *one-time* (a single purchase), and *usage-based* (metered per unit with a free allowance, e.g. Delivery Dispatch per dispatch, Fiscal Bridge per transmission, WhatsApp Receipts per message). Free apps install with no gate at all.
- **Buying or trialing.** From a catalog card, **Subscribe** (or **Start free trial**) takes you to Stripe-hosted Checkout - your card is collected by Stripe, never by this server, so the store stays in the lightest PCI scope. Trial length follows the app, or the `ADDON_TRIAL_DAYS` default (14 days). Collecting a card up front is optional (`ADDON_TRIAL_REQUIRES_CARD`).
- **Installing is gated.** Installing a paid app with no live entitlement returns *402 Payment Required* and the app prompts you to subscribe first; a free app installs immediately.
- **Managing.** The Apps page lists every entitlement with its status, next renewal date and this-period usage. **Cancel** a recurring add-on keeps it live until the paid period ends (it stops at renewal); **Reactivate** reverses a cancel-before-renewal. One-time and usage cancellations revoke the token straight away.
- **Usage and invoicing.** A metered app records billable events; each period the platform sums them beyond the free allowance, applies the per-unit rate (optionally clamped to a soft cap) and charges the stored card, marking events billed so a re-run never double-charges.
- **Non-payment.** A failed renewal moves the entitlement to *past due*; after `ADDON_GRACE_DAYS` (default 7) it is cancelled, the installation is disabled and its token revoked, with a `APP_DEAUTHORIZED` audit entry. Nothing is deleted - history and audit are kept.
- **Honest money flow.** Add-on purchases are the platform billing you for its own software (standard SaaS), collected on the platform's own Stripe account and ledgered separately from customer takings - this is not a payment-facilitation or fund-holding arrangement, and any publisher revenue-share is settled off-platform. Platform collections are reconciled on a dedicated signed webhook endpoint (`/api/webhooks/stripe-platform`, §37). With no Stripe keys configured, every purchase degrades to a clearly-labelled **simulator** so the whole flow can be rehearsed without real money.

### 32.10 Peer benchmarking

**Where: Benchmark.**

Ten metrics - average basket, gross margin, labour cost, shrink, discounting, attachment rate, repeat customers, digital share, inventory turns and daily sales - compared against stores in your country, trade and size band.

- A cohort smaller than the k threshold never publishes, not even a median. Outliers are clipped into the 5th-95th percentile range and a calibrated noise figure is added to what is shown.
- The page publishes the privacy ledger with every figure: cohort size, k, noise applied, participation rate. A suppressed cell is the model working, not a missing feature.
- Contributing your own numbers is what makes the comparison exist at all; the participation rate is shown alongside every metric.

### 32.11 Exchange rates and multi-currency consolidation

**Where: Exchange Rates.**

A group that trades in more than one currency needs one honest number at the end of the month.

- **One complete currency list.** Every currency picker on the platform - the converter here plus Settings, Registers and Payment Links - is the same searchable **ISO 4217 catalog of 179 codes** (all active legal tenders plus supranational, unit-of-account and precious-metal codes), with a filter box so any of them is reachable however long the list. The converter never offers a narrower set than the rest of the store.
- **A provenance-tagged rate table.** Store a rate per pair and effective date - imported in bulk (paste a template, or pull live) - each row tagged with its source and timestamp, and read the full history back.
- **A live provider, when you have one.** Point `FX_RATES_URL` at a rates feed and the **Live provider** card shows whether it is wired up (a custom feed or the built-in default), how many stored rows you hold, and when the last pull landed. With no provider configured the layer still works - it falls back to your stored rates, then to a built-in static table - and says so plainly instead of failing.
- **The converter, with the basis it used.** Enter an amount and any two currencies and choose **Convert**. It answers directly, by inverse, or by triangulating through a common base, and always tells you *which* basis priced it - **LIVE** (a fresh quote pulled from the provider on the spot), **STORED** (your newest imported rate) or **STATIC** (the built-in table) - which rate it used, and a staleness warning when that rate is older than your tolerance. Flip the **Live** switch off to price strictly from your own stored table.
- **One rate, everywhere.** Franchise consolidation (32.8), subscription revenue and any cross-currency report all draw on this single table, so the same pair is never quietly priced two different ways. A provider outage degrades to the freshest stored or static rate rather than dropping the number.

### 32.12 Subscriptions and recurring billing

**Where: Subscriptions.**

Recurring revenue runs through exactly the same money path as a one-off sale.

- Plans cover daily, weekly, monthly, quarterly and yearly intervals, optional trial days, and feature lists; prices are kept in the plan's own currency.
- Each billing cycle runs automatically: invoices open, payment is attempted through your configured provider, and failures walk a dunning ladder (retry at 1, 3, 7, 14 and 21 days) before the subscription expires - no silent churn.
- Cancel immediately or at period end, reinstate later, and prorate when a customer changes plan mid-cycle.
- The dashboard shows live MRR, status mix, open invoices and twelve months of collected revenue; every invoice keeps its attempt history for audit.
- A webhook endpoint lets a payment provider push success or failure straight back, so status updates are instant rather than waiting for the next cycle tick.

### 32.13 Enterprise single sign-on and directory sync

**Where: Settings, Single Sign-On panel.**

- Two federation protocols: OIDC (authorization-code, with provider discovery and signature-verified ID tokens) and SAML 2.0. Add as many connections as you have directories, each with its own label.
- Staff simply type their work email: the domain whitelist decides whether they sign in with a password or are redirected to your identity provider, and their account - with a staff role - is provisioned automatically inside your organization on first login. Automatic provisioning can never claim or merge an existing owner account.
- Client secrets are write-only: stored encrypted, never returned to the browser afterwards.
- Directory sync (SCIM 2.0) lets your identity provider create, update and deactivate staff accounts as roles change, always scoped to your organization. Deactivating is never destructive, and the last active owner of an organization cannot be removed by directory sync.
- Trust is fail-closed: unsigned SAML assertions, mismatched issuers, wrong audience, expired tokens and replayed nonces are all refused.

### 32.14 Country tax defaults and payment-gateway breadth

**Where: Fiscal (Default consumption tax panel), Settings, Integrations.**

So that opening a store in a new country is a selection rather than a research project, the platform keeps two world maps of configuration.

- **Country tax profiles.** Beyond *how* a receipt is sealed (§32.1), the Fiscal page answers *what the default rate is*. It carries the standard VAT/GST/sales-tax rate and the common reduced slabs for 100+ markets - Nigeria 7.5%, Kenya 16%, South Africa 15%, Germany 19%, Saudi Arabia 15%, the UAE 5%, India's 5/12/18/28% GST slabs, Japan's 10% with an 8% reduced food rate, and so on (rates reflect the mid-2026 global survey and are sensible defaults, not legal advice). Your selected country is highlighted with a **suggested rate** you can use to pre-fill the organisation tax rate; tax-free and unknown markets return 0 rather than a wrong non-zero guess. Actual return filing is delegated to a TAX_COMPLIANCE integration (Avalara, TaxJar, Stripe Tax, Sovos).
- **Payment-gateway breadth.** The Integrations catalog now lists the major regional processors on every continent alongside the global names: Interswitch, Yoco, PayFast, DPO and PesaPal (Africa); Cashfree, Paytm, PhonePe, SafePay and SSLCommerz (South Asia); Xendit, 2C2P, iPay88 and VNPay (Southeast Asia); Telr, PayTabs, Moyasar, HyperPay, Amazon Payment Services, Tap and iyzico (MENA and Türkiye); Toss Payments, KG Inicis, Multi Payment, UnionPay (East Asia); Mollie, Worldline, Nuvei, SumUp, Adyen, and more. Each is a bring-your-own-credentials connection - the platform stores the API keys and webhook secrets encrypted and never fabricates a partner endpoint.
- **Suggested rate, applied automatically.** When a new business is created, its tax rate is pre-filled from this table using the sign-up country, so the very first receipt is already taxed correctly; tax-free and unknown markets seed 0 rather than a wrong non-zero guess. You can always override it in Settings.
- **Country compliance profiles.** The Fiscal page also carries a per-country compliance card: the privacy/data-protection law that governs customer data (GDPR, NDPA, LGPD, PIPL, DPDP and so on), whether records must stay inside the border (data residency), the local name for your tax identifier, the mandated e-invoice message standard, and the default legal lines a receipt is expected to print. These lines seed your receipt footer automatically (Settings can still override it). This is routing and guidance to configure a market correctly, **not legal advice** - nothing here auto-submits to a regulator.
- **Language breadth.** The interface ships in seventeen languages (§ Choosing your language and region), **all fully translated** and including three right-to-left scripts, so the register speaks the customer's language in most of the world's major markets. A continuous-integration check enforces that no locale silently drops back to English.

### 32.15 Regional payment gateways

**Where: Fiscal (Regional payment gateways card), Integrations.**

Most of the world does not pay by card. Alongside the card PSP layer (Stripe and an offline simulator), the platform ships first-class charge adapters for the three gateways that dominate their regions, each driven by its own **documented public REST API** and the merchant's own credentials:

- **Paystack** (Nigeria, Ghana, South Africa, Kenya, Egypt) - hosted checkout returning an authorization URL; webhooks authenticated by an HMAC-SHA512 `x-paystack-signature`.
- **Flutterwave** (across Africa) - hosted checkout; webhooks authenticated by a shared `verif-hash`.
- **M-Pesa via the Safaricom Daraja API** (Kenya, Tanzania) - an STK-Push PIN prompt to the customer's handset; callbacks are unsigned, so settlement is confirmed by a status query before it is trusted.

A connection stores its keys encrypted at rest (never returned to the browser). **With no credentials configured, every charge runs in a clearly-labelled simulation** so the full flow - initiate, redirect or PIN prompt, webhook, reconcile - can be rehearsed offline before a live account exists. Nothing here invents a partner's endpoint or pretends a demo is real money.

**Settlement happens in the order's own currency.** A charge raised against an order must be
paid in the currency that order was written in. Asking a gateway to settle, say, a Kenyan
order in US dollars is refused with a plain explanation rather than converted for you: no
exchange rate is stored alongside a payment, so converting it would silently change the amount
the customer owed. Two things follow from that rule.

- **At the counter.** Presenting a currency other than the order's is rejected before any money
  moves, and the register is told which currency the order expects.
- **At the callback.** If a gateway reports back a currency or an amount that differs from the
  order, the payment is held as **AUTHORIZED and uncollected**, a currency-mismatch entry is
  written to the audit log, and the response carries a warning instead of a green tick. The
  order stays unpaid until a person confirms what genuinely cleared.

Only payments in the order's own currency count toward marking it paid, so a foreign deposit can
never be mistaken for settlement - not by a webhook, and not by a reconciliation pass.

## 33. Storefront, Delivery, Labels and Trading Insights

This group turns the back office outward and onward: a public online shop, real purchase orders that reach your suppliers, printable barcode labels, delivery-partner connectors, and the two reports that tell you *when* you trade and *what* is not selling. Each is a tick box away, not a second system.

### 33.1 Online Storefront and click & collect

Give customers a branded web shop that draws on the same catalog, stock and orders you already manage.

- Open **Sell > Store** (Storefront) to configure a shop: enable it, choose its address (slug), pick-up versus delivery options, collection time slots, a delivery fee, a minimum order, whether payment is taken on pick-up, a header message and a theme colour.
- Customers visit the public shop at `/shop/your-slug`, browse what is in stock, build a basket and place an order for collection or delivery. They receive a status link (`/shop/your-slug/status/…`) to follow their order without signing in.
- Every storefront order drops straight into **Orders** and the fulfillment pipeline with its own storefront reference, so the register, the kitchen and the reports all see it. Use the Storefront queue tab to accept, prepare or hand over orders.
- Storefronts are scoped to your organization and location, and never expose another tenant's catalog.

### 33.2 Purchase orders that reach suppliers

Section 8 described purchasing; it is now a full order lifecycle rather than a single entry.

- Create a purchase order as a **draft**, add lines from your product catalog (cost defaults to the product cost price), then **Create and send** to email the supplier directly.
- Receiving can be **partial**: enter the quantities that actually arrived and the order moves to **PARTIAL**, updating stock and writing a single expense ledger entry per receipt. Receiving is the moment stock and accounts move — sending an email never commits money.
- Orders generated automatically by replenishment carry a provenance badge so you can see they originated from a forecast run, and every order can be tied to a **location**.
- Drafts can be edited or deleted; sent orders can be received or cancelled with a reason.

### 33.3 Barcode and shelf-edge labels

- Open **Merchandise > Labels**, select the products to label and choose a label size.
- Each label carries the product name, price and a scannable code. Manufacturer barcodes are kept as-is; products without one get a stable, internally generated EAN-13; codes with letters fall back to CODE128.
- Print a formatted sheet from the browser, or send the run straight to a connected ESC/POS label printer.

### 33.4 Delivery-channel connectors

Connect outside aggregators and own-fleet couriers without custom code.

- Open **Sell > Delivery** and add a connection: pick a channel from the catalog, set its name, and supply the API key and webhook secret. Secrets are stored encrypted and are write-only — leaving a field blank keeps the stored value.
- The channel catalog is **global by design**, grouped by region so no part of the world is missing: the Americas (DoorDash Drive, Rappi, iFood, DiDi Food), Europe (Deliveroo, Glovo, Wolt), the Middle East (Talabat, Getir, Yango), **Africa (Bolt Food, GIG Logistics, Kudi, Jumia Express)**, South Asia (Swiggy, Zomato, Dunzo, Shadowfax, Delhivery, Porter), East Asia (Meituan, Ele.me, Dada), Southeast Asia (Grab, foodpanda, Lalamove), the CIS (Yandex) and Oceania (EASI, Sendle) — plus your own fleet and a universal bring-your-own-API connector for anything local.
- Point the partner at your callback URL (`/api/delivery/webhooks/<provider>`). Inbound status updates are verified with a signed HMAC header and a replay window before they touch an order, and progress only ever moves forward, so a late message cannot rewind a delivered order.
- Dispatch an order to a connected channel to get tracking; without a live dispatch URL the platform runs in an explicitly **simulated** mode so you can test the whole flow safely. The page shows per-channel performance and a live dispatch queue.

### 33.5 Peak-hours and dead-stock reports

Two reports that turn raw history into decisions.

- **Reports > Trading patterns** renders a Monday-first day-by-hour heatmap computed in each store's own time zone, with the busiest and quietest slots, revenue per slot and a trade-concentration figure — the evidence for rota and stock decisions.
- **Reports > Dead stock** flags lines that have not sold, grades them SLOW / DEAD / FROZEN, estimates months of cover, ranks them by the cash actually tied up, and suggests an action (promote, discount, transfer or write off).

## 34. Quotes, Backorders, Service Work and Team Operations

Everything before this chapter assumed the goods were on the shelf and the sale was the end of the story. This chapter covers the rest of a working shop: priced promises nobody has paid for yet, units that have not arrived yet, work that has not been done yet, and the people whose hours decide whether any of it happens. Every screen here has its totals computed on the server from the lines you entered, so what you quote is what you will charge.

### 34.1 Quotes and estimates

**Where: Sell > Quotes & Estimates.**

A quote is a priced, expiring promise. It never moves stock and never posts revenue - it becomes a sale only when you convert it.

1. Choose **New quote**, pick the customer (optional), a valid-until date and any notes, then add lines: product, quantity and unit price. Leave the price blank to accept the catalog price.
2. Subtotal, tax and total are calculated by the server from those lines; the screen never adds anything up itself.
3. Move the quote along with the row actions: **Send** when it leaves your desk, **Accept** or **Decline** when the customer answers, and **Convert to order** once it is accepted. Conversion copies the lines into a real order and leaves the quote marked as converted, pointing at what it became.
4. Filter by status to see what is outstanding: draft, sent, accepted, declined, expired or converted.

### 34.2 Backorders and special orders

**Where: Sell > Backorders.**

The shelf is empty but the customer still wants the item, so the sale becomes a promise to deliver.

- Record what is owed: product, customer, quantity, unit price, the deposit you took and an expected date. The summary at the top totals the open promises and the deposits you are holding.
- Rows move from open, to partially fulfilled as units trickle in, to fulfilled when the customer has everything - or to cancelled with a reason. A promise past its expected date is flagged as overdue.
- **Stock only moves at fulfilment.** Until then the unit does not exist on your shelf, and the deposit is a liability rather than revenue.

### 34.3 Appointments, work orders and rentals

**Where: Sell > Service & Rentals.**

One page with three tabs, because they share a shape: work booked against a customer and an employee, priced from lines.

- **Appointments** - a slot with a start and end, an assigned employee and the service requested, moving through booked, confirmed, in progress, completed, cancelled or no-show.
- **Work orders** - the paperwork for a repair, service or install: the device, the reported problem, the diagnosis, labour and parts totals, an optional warranty date, and a status that includes waiting for parts.
- **Rentals** - an agreement with a start, a due date and a return date, a deposit, a rate, and lines for what went out. Returning everything closes it; coming back late leaves the late fee on the record.

Because every total is recomputed server-side, an appointment deposit and the invoice for the same job cannot drift apart.

### 34.4 Labour and the rota

**Where: Workforce > Labour & Rota.**

The weekly view is the unit of work.

- Build the roster as a **draft**, add shifts per employee, and let the page show the conflicts the server would refuse to publish - double bookings, people outside their availability, and coverage gaps.
- Publish when the week is settled. Time-off requests and shift-swap requests come in from staff and are approved or refused here, alongside each employee's availability.
- Close a period into a **payroll run**. Hours are taken from the clock where people punched in and from the published roster where they did not, and the table marks which figure is which - an estimate is never presented as a measured hour.
- Overtime is split by the payroll service from the rules you configured, not by a flat multiplier, so the figure can be defended line by line.

### 34.5 Tip pooling

**Where: Workforce > Tip Pooling.**

- Create a pool rule: the split method (**by hours worked, by sales rung, by role points, or equally**), the roles that take part, the points each role is worth, whether cash and card tips both join the pool, and a minimum hours threshold for a shift to count.
- Compute a distribution for a date. Shares are allocated with largest-remainder rounding, so they always add back up to the pool to the cent - no missing penny at the end of the night.
- Distributions are shown per employee and kept for payroll.

### 34.6 Loyalty tiers

**Where: Growth > Loyalty Tiers.**

A flat earn rate makes "gold members earn double" impossible. Tiers are a ladder keyed on **lifetime** points - lifetime, not balance - so redeeming a reward never demotes a customer for spending points they earned.

- Add tiers with a name, a minimum lifetime points threshold, a points multiplier and the perks that come with them.
- **Evaluate** a customer to see the tier they currently qualify for and what the next rung needs.

### 34.7 Report builder

**Where: Finance > Report Builder.**

Instead of a fixed list of reports, assemble your own - safely.

- Pick a **source** (sales, orders, products, inventory, payments, labour, tips, customers or loyalty), then the columns you want. The server publishes the closed vocabulary of sources and columns, so an invalid column is refused with a clear message rather than quietly returning an empty table.
- Add filters, a group-by and a sort, then **Run** to see the result. Nothing is queried straight from the browser; the definition is validated first.
- **Save** a definition to reuse it, and **export** any run to CSV for a spreadsheet or an accountant.

### 34.8 Card terminals

**Where: Sell > Card Terminals.**

Every other charge in this product is tokenised, which is right for the web and useless at a counter where the guest taps a physical card.

- The page first tells you whether a card-present provider is configured. When it is, pair a reader with its registration code and pick the device type; paired readers show online, offline or disabled, with the last time each was seen.
- Start a charge against an order, or type an order id to send the guest to a reader this workstation cannot drive directly. For restaurants, capture at the tipped total once the guest has written it down.
- Pending payments can be cancelled before they settle, and a settled charge can be refunded. Card data never reaches your servers - the reader talks to the provider directly.
- **Capturing part of a total leaves the order open on purpose.** When you capture, the app adds
  up what has genuinely settled on that order - refunds subtracted, an authorised-but-uncaptured
  amount not counted - and marks it **PAID** only when that covers the total. Anything short
  comes back with the remaining **balance due**, so a shift can close knowing a second card, a
  cash top-up or a split payment is still owed. A tip written after authorisation adjusts the
  total in the same step, and the covered figure already accounts for it.

### 34.9 Channel sync

**Where: Platform > Channel Sync.**

This is a connector, not a directory: Shopify, WooCommerce and BigCommerce.

- Add a connection with the shop domain and an access token (plus a webhook secret where the provider uses one). Credentials are encrypted at rest and never shown again - leaving the field blank keeps the stored value.
- **Import** pulls products and orders in; because imports are idempotent, running one twice does not duplicate anything. **Export** pushes your catalog out.
- Map an outside product to one of yours when the names do not match, and read the sync log when something fails: it says why, instead of turning a green tick into a lie.

### 34.10 Kiosks and customer displays

**Where: Workforce > Kiosks & Displays.**

A paired device authenticates with a token, not a login.

- Create a pairing in **Kiosk** mode for self-service ordering, or **Customer display** mode to mirror the live basket on a pole display or second screen, attached to a register.
- The token is shown **once**, at pairing time, together with the device URL (`/device/<token>`) to open on the tablet. Afterwards the list shows only a short preview of the token: a stolen tablet is then a support ticket you revoke, not a credential leak.
- **Revoke** a pairing to cut that device off immediately.

### 34.11 Weighed items and age-restricted sales

Two guard rails at the till that exist because shelf-edge reality is not always a barcode and a unit price.

- **Weighed goods.** A product sold by weight carries a unit of measure and a PLU. Ring it by scanning the scale label or opening the scale entry and typing the PLU, then enter the weight the register asks for; the line keeps its unit of measure all the way to the receipt and the stock ledger.
- **Age-restricted goods.** A product with a minimum age stops the sale with an ID check before payment. Record the customer's date of birth and the document (driving licence, passport or national ID) with its last four characters. Where no document is produced, a supervisor can tick the override instead - it is recorded against the sale and the supervisor's name, and only a manager may use it. **Cancel sale** closes the check without taking payment.

Both records travel with the order, so an inspection can see exactly what was verified, for which age limit, and by whom.

## 35. Platform Administration (Super Admin)

Everything in the previous thirty-four sections is what a merchant sees inside their own store. This section is what the **Unified POS platform team** sees across every store - the SaaS-operator surface that runs the service itself. It lives at **/admin** (Admin Portal in the sidebar), is visible only to a **SUPER_ADMIN** account, and every action it takes is written to the tenant's audit log.

The entrance is a dedicated sign-in page at **/platform/login**, reachable from a small **Platform Console** link in the legal footer of every screen. It uses the same credential check as the regular Sign In but refuses any account that is not SUPER_ADMIN, so a tenant employee who wanders into the wrong door is bounced with a clear message rather than being signed in under a session they cannot use. Once an operator is through, the browser is redirected to **/admin**.

Where a merchant's Owner administers their business, a Super Admin administers the platform. The two planes never meet: no tenant-side role can reach /admin, and a Super Admin never needs to sign in as a merchant to help one.

### The console at a glance

The header shows seven live counters sourced from the platform overview endpoint:

- **Tenants** - every Organization on the platform.
- **Active** - tenants currently covered by a paid period.
- **Trialing** - tenants in their free trial window.
- **Suspended** - tenants past the grace window, whether by operator action or by the scheduler. Past-due accounts are counted in here as well, because to a member of staff trying to open a register the two states have the same consequence.
- **MRR** - the sum of each active tenant's plan normalised to a monthly figure (yearly tiers divide by twelve).
- **Lifetime revenue** - the total across every PlatformPayment recorded on the platform, net of anything refunded.
- **Faults 24h** - how many server errors the API produced in the last day. It reads calm at zero and turns amber on the first non-zero value, because a platform that has produced an error in the last 24 hours is a platform with something to look at.

To the right of the header sits the **Maintenance** control described under "The global off switch" further down. It is the only button on this screen that changes what every merchant on the platform experiences at once, so it is deliberately kept away from the tabs where the everyday work happens, and it changes label to **Traffic stopped** while it is engaged.

Six tabs organise the console: Accounts, Users, Plans & Payments, Revenue, History and Errors.

### Accounts

The Accounts tab lists every tenant with its owner, current platform plan, user count and paid-through date, and a colour-coded status badge (Active, Trialing, Past due, Suspended, Cancelled, Archived). Actions available per row:

- **Assign plan** - pick a Platform Plan from the dropdown. Choose Start trial on the row to open the plan's configured trial window instead of an immediate charge.
- **Suspend** - the tenant's staff cannot sign in; the database, orders and history remain fully intact.
- **Restore** - lift a suspension without changing the paid-through date.
- **Cancel** - end billing but keep the data. Use this when a customer asks to close the account without deleting it.
- **Record payment** - a small form (amount, months, method, optional reference). Saving extends the tenant's paid-through date from whichever is later - today or the existing coverage - and automatically flips a Suspended or Cancelled tenant back to Active. Each payment appears on the Billing tab and increments MRR / lifetime revenue.
- **Archive** - recoverable soft-delete. Nothing is destroyed; only reinstated by an explicit Reinstate action.
- **Reinstate** - recover an archived or cancelled tenant.
- **Purge permanently** - the irreversible action. Requires the operator to type the tenant's exact name into the confirmation dialog. Cascade-deletes the tenant's users, employees, orders, payments, subscriptions, audit log and everything else. A purge is logged to the server console before the delete runs (the audit row itself cascades with the tenant), which is the only durable record that the tenant ever existed. Use Archive unless a regulator or a court order requires erasure.
- **Inspect** - the read-only tenant drill-down described under "Seeing what a tenant sees".

### Users: the roster of everyone

The Users tab is the cross-tenant people view - every account on the platform, whichever Organization owns it. Regular tenants see only their own staff on their own Employees page; this is the operator's list of everyone.

Each row carries the account name, the email (with an **MFA** marker where a second factor protects it), the role, the tenant it belongs to together with that tenant's plan and status, **Signup** - the day the account was created, with the exact timestamp on hover - **Last login**, and whether the account is enabled. The last-login cell is written as an age (*4 hours ago*, *3 weeks ago*) rather than a raw date, because the question an operator is asking is how stale an account is; hovering gives the precise moment **and the IP address the sign-in came from**, which is what you want when an owner reports that a receipt was issued they know nothing about. An account that has never signed in reads **never** instead of a blank cell, so a seat that was provisioned and never used is visible at a glance.

- **Search bar** - one box, labelled *Find anyone: name / email / tenant*. It matches a fragment of an email address, a person's own name case-insensitively, or a **tenant name** - typing a store's name returns that store's staff, which is the shortest path from an emailed support ticket to the accounts involved. A separate dropdown filters by role, from Cashier up to SUPER_ADMIN, and a refresh button re-reads without losing the query. When a search matches more accounts than one page carries, the table says so in words - *Showing the newest 25 of 340 matching accounts, narrow the search to reach the rest* - rather than letting a truncated list be mistaken for a complete one. A search that matches nothing names the query it could not find.
- **Add user** - create a new account inside any existing Organization with a chosen tenant role (Owner, Admin, Manager or Cashier). Super Admin is deliberately **not** on the list; the platform-admin credential is bootstrapped once via `ensurePlatformAdmin()` on server start and cannot be granted from the console. Every created user is written to the target tenant's audit log with the operator's email as the actor.
- **Deactivate / Reactivate** - the block button. It removes the account's ability to sign in **and** ends every session it already holds, on every device, at that session's next request: a cookie or bearer token minted before the block stops verifying immediately, so logging someone out at end of shift or during an incident does not wait for a token to expire. Deactivating is not destructive - historic sales, refunds and audit rows still attribute to the person - and reactivating restores access without touching anything else. Neither button is offered on another operator's row: a platform team must not be able to lock each other out of the console by clicking, so removing an operator's access is a deliberate credential rotation instead.
- **Reset password** - for a locked-out user, a forgotten credential, or a session left open on a shared machine. The dialog takes an optional new password; leave it empty and the platform generates a strong temporary one and displays it **once**, with a copy button, in a banner that is never written to the server log, the audit trail or the URL. Whichever way the new password was chosen, the reset:
  - revokes every live session the account holds, exactly as a deactivation does, so the old credential stops working the moment the new one exists;
  - clears a failed-attempt lockout and re-enables an account that had been disabled, so one action resolves a lock-out call instead of two;
  - refuses a password that breaks the tenant's own length or complexity rule, rather than quietly saving one that can no longer be signed in with;
  - refuses to reset the password of the account you are signed in as, pointing you at the account settings page where the current credential must be proved first;
  - demands that you type the **target operator's exact email address** when the account being reset is another SUPER_ADMIN, because that one row can hand over every tenant on the platform;
  - writes an entry into the affected tenant's own audit log naming the operator who performed it, so a reset done from the platform console is never confused with the customer changing their own password.

  After it succeeds, the console confirms whose password was changed and states that their sessions were signed out, and the action appears in the History tab as an operator reset rather than as a sign-in.

### Plans & Payments

Two cards on one page:

- **Platform plans** - the four default tiers (Starter, Growth, Scale, Enterprise) are seeded automatically on first boot. Add new tiers, edit prices, switch a tier to yearly, set trial days, and mark a tier inactive so it stops appearing on the Pricing page without breaking any tenant currently subscribed to it.
- **Payments ledger** - every PlatformPayment across the platform, newest first, linked back to the tenant that made it. This is the raw record feeding MRR and lifetime revenue. Each row shows what was charged, what has been given back and the **net** figure that stands, so a partly returned payment reads correctly without anyone doing arithmetic; a payment belonging to a tenant that has since been purged is labelled *deleted tenant* rather than vanishing from the ledger.
- **Refund** - the money action on each row, offered only while something is still refundable. The dialog opens pre-filled with exactly the amount that remains, offers a *Refund in full* shortcut, and will not submit without a short written reason. It rejects an amount larger than the remaining balance and rejects a second refund of a payment that has already been returned in full, so the ledger cannot drift into owing money twice. On success it reports the refunded amount, the original amount and the net that was kept.

  A refund deliberately **does not** shorten the tenant's paid-through date. Returning money that was charged in error and deciding how much service that money bought are two different questions, and conflating them means an operator who issues a goodwill credit also silently cuts a customer's coverage short. Use Suspend or Cancel when access should end, and keep the two decisions recorded separately.

  This is the platform refunding a tenant for that tenant's own subscription to Unified POS. It is not a merchant refunding one of their customers - those stay on the tenant's own Payments screen, under the tenant's own permissions, and no operator action can reach into a store's till on a customer's behalf.

### Revenue

A twelve-month bar chart drawn with plain CSS - no chart library, no external dependency. Each column is one calendar month and its height is proportional to the highest month in the range. The lifetime total is shown alongside. Use this to sanity-check whether the trial-to-paid conversion is landing where you expect.

The figures are net: each month reports what was charged, what was refunded and what is left, and the columns are drawn from what is left. A month in which you issued credits therefore shows the money leaving, which is the point of looking at it.

### History

The History tab is the cross-tenant change feed. Every account-affecting action - suspend, restore, cancel, archive, reinstate, purge, payment recorded, plan assigned, user created, user deactivated or reactivated, password reset by an operator, platform payment refunded - is an entry with the time, the tenant, the action, the operator's email and the before-and-after payload.

A scope dropdown switches between two views of the same ledger:

- **Lifecycle actions** (the default) filters to the account-affecting action types so that merchant-side noise - product edits, customer refunds - does not drown the platform record out.
- **Everything changed** lifts the filter and shows the full audit trail across all tenants, including ordinary merchant activity such as sign-ins.

Both views carry the global maintenance flips: "who stopped the platform, and when" is answerable from either, because hiding the most consequential action on the platform from the widest view would be backwards. Filtering to one tenant deliberately does not show them, since they were never that tenant's business.

Actions taken by the operator plane itself - an operator signing in or out, a credential reset with no tenant context - are recorded against the platform rather than against a tenant, and appear with **Platform** in the Organization column. The account that can stop every service on the platform leaves a trail like any other account; those rows cannot be read from inside a tenant, because every tenant-facing audit query filters on its own tenant.

The feed is served from the platform's own record of events rather than from a live join onto the tenant table, so a row whose tenant has been purged still appears - labelled *deleted tenant*, since the tenant is what is missing rather than the entry - instead of failing. A change log that disappears because a customer closed their account is not a change log.

### Every error, and who hit it

The Errors tab answers the question a support call always starts with: *what broke, and who was standing there when it did*.

Every server-side fault the API produces is stored with the request that caused it - method and full path, the status code, the error message, the time, the request id, the client's IP and user agent, and **the account attached to the session that made the call**, resolved to a name, a role and the tenant they belong to. A fault hit by somebody who was not signed in is stored as *anonymous* rather than with a blank column. The detail view of a fault carries the stack trace alongside that attribution, and the request id in it matches the request id in the server log and in any error-reporting service the deployment has configured, so one incident can be followed end to end.

What the tab does with that:

- A filter between **All faults** and **Unacknowledged**, so a triage pass can be finished and seen to be finished.
- Per row, **Details** opens the full record and **Ack** marks it seen; acknowledging clears the open item everywhere it is counted.
- A **Faults 24h** count in the header, and a *Most frequent endpoints (last 7 days)* card, which is usually enough to turn a hundred individual errors into one bug.
- **Prune 14d** deletes stored faults older than two weeks, so the table cannot grow without bound on a long-lived deployment.
- A footer line giving the stored count, the unacknowledged count, and - if the write throttle had to discard anything during a burst - exactly how many rows were dropped, with the plain admission that the feed is therefore under-reporting. A monitoring surface that hides its own blind spots is worse than no monitoring surface.

Only genuine server faults (5xx) are stored. A rejected password, a missing field or an unauthorised call is a 4xx: it is the caller's problem rather than the platform's, it can be generated by the thousand by anyone with a browser, and storing it would bury the failures that matter. Writes are throttled and bounded per column so that a fault looping at a hundred requests a second degrades the error feed instead of taking the API down with it, and a fault that cannot be stored is swallowed rather than surfacing as a second error inside the error handler.

### The global off switch

**Maintenance** stops tenant traffic platform-wide without restarting anything. It is a stored setting that the request path reads, so it takes effect on the next call and is gone on the next call after that - no deploy, no process signal, no window in which half the servers are running one configuration and half another.

While it is engaged, every tenant-facing API call is answered with **503**, a `PLATFORM_MAINTENANCE` code, the message the operator wrote, and a `Retry-After` header, so a well-behaved client waits instead of hammering. The console shows a red banner for as long as the state is live, with a **Resume traffic now** button in it, because standing on an off switch must be impossible to forget.

Merchants are not left to infer it from failures. The message the operator typed appears at the bottom of every screen on the merchant's side, the sign-in page included, with the expected return time when one was given, and it clears itself as soon as the platform reports that it is serving again - so an announced window reads as "upgrading, back by 14:20" rather than as six broken panels and a support ticket. That notice cannot be dismissed, because a platform-wide stop that each person can individually hide is a notice only the people who ignored it will still be seeing. Operators do not get it: their own console already says the switch is on, and carries the control to turn it back off.

Four properties make the switch safe to touch in production:

- **The things that must keep answering, do.** Health and readiness checks, metrics, the public `/api/status` probe, the sign-in, sign-out and MFA endpoints, and the platform console itself stay reachable. A watchdog that cannot read `/api/health` will decide the box is dead and restart it - so a maintenance window would produce a restart loop instead of a quiet platform - and an operator who could not sign in during their own outage would be locked out of the only control that turns traffic back on. The status probe staying reachable is also how a blocked browser discovers on its own that the window has ended, instead of waiting for the person to reload.
- **An announced window is not measured as downtime.** Traffic the switch refused is sorted into its own class, out of the availability ratio, the error count and the latency figures, so taking a deliberate ten-minute window does not burn error budget, does not fire burn-rate alerts on the operator's own switch, and cannot trigger the service credits published to tenants. A 503 that nobody announced - a crash, an upstream gateway, an out-of-memory worker - is still charged as the outage it is, because the exclusion is keyed on the switch marking its own refusal rather than on the status code.
- **It cannot be left on by accident.** Enabling it requires a message for the users who will see it and typing MAINTENANCE as confirmation. An optional auto-resume time lifts it on a schedule, and any auto-resume time more than 72 hours out is pulled back to 72 hours, so a mistyped date cannot stop the platform for a month. If the stored state says the window has already passed, it is treated as off.
- **It fails open.** The switch is stored in the database. If that read cannot be answered, the platform serves traffic rather than refusing it, and the operator is told the state could not be read. A control that takes the platform down when it becomes unreadable is not a control.

The dialog lists who stopped the platform and when, with each flip's message and window, keeping the last twenty changes. The platform is a single service rather than one tenant's database, so these flips are not tenant audit rows - they live with the switch itself and surface in the History tab.

### Seeing what a tenant sees

Every Accounts row has an **Inspect** action that opens that tenant's own world, read-only: their plan and account state, lifetime revenue net of refunds and what has been refunded, counts of their orders, products, customers, employees and registers, the store settings a customer would see (name, time zone, currency, idle-lock), their most recent orders, and their users ordered by most recent sign-in - which is how you find out that the account which issued the odd receipt belongs to a cashier who has not signed in for six weeks. Below that sits their complete change history, so the question "did the customer change this, or did we?" is answerable without asking them.

The view is explicitly not an impersonation. The API marks the response read-only and the console offers no control inside it, because an operator looking over a merchant's shoulder is a support act, while an operator *acting* as a merchant destroys the merchant's own audit trail: the platform could no longer tell its own changes from the customer's. Nothing here mints a token, so there is no session to leak and no way to leave a signed-in merchant browser behind. Every inspection is written into **that tenant's own** audit log, with the operator's email as the actor, so a customer who asks whether support looked at their data can be shown the answer rather than given a guarantee.

### Automatic enforcement

Beyond the manual controls, the scheduler runs a **platform.suspend-overdue** job every six hours (with an initial run on start-up). Any tenant past its paid-through date plus a seven-day grace window is auto-suspended and its staff signed out at the next request. The scheduler only ever writes status; it never deletes anything, so no automation can produce an irreversible outcome.

### Security model

- Every route under `/api/platform/*` is wrapped in `requireSuperAdmin` middleware. An unauthenticated call returns **401**; any authenticated non-SUPER_ADMIN call (including Owner of the biggest tenant) returns **403**. Regular tenant admins never see the platform plane, and the browser route at `/admin` redirects them out.
- The console is scoped: platform Super Admin sees across tenants; every tenant role sees only inside its own Organization. A related fix ensures the tenant-level `GET /api/auth/users` endpoint now filters by the caller's organization, so a store's Manager cannot enumerate users in another store.
- Destructive actions are guarded twice: Suspend is reversible by Restore; Archive is reversible by Reinstate; only Purge is permanent and it requires the exact tenant name typed as confirmation, so an accidental click cannot destroy a customer's data.
- The four actions that can do real harm each ask for something extra before they run: Purge needs the tenant's exact name, a refund needs a written reason, the off switch needs MAINTENANCE typed, and resetting another operator's password needs that operator's exact email. Buttons are disabled until the confirmation is present rather than relying on a dialog the eye learns to skip.
- An operator cannot be deactivated from the console, and cannot reset their own password from it. Blocking peers has to go through rotating their credential, which forces the harder confirmation, and changing your own password through the console would let a borrowed session silently take a second account rather than proving the first one.
- Every platform write - plan assigned, payment recorded, refund issued, user created, blocked, unblocked or reset, tenant inspected, switch flipped - is attributed to the operator's email, in the tenant it affected. The console has no anonymous hand.

### Getting a Super Admin account

The account is bootstrapped automatically at every server start (`ensurePlatformAdmin()`), which upserts one by email so it is safe to repeat:

- In **development**, the fallback is `platform@unifiedpos.com` with the password printed once to the server log.
- In **production**, the operator must set both `PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD` in the environment; without them the account is not created and the platform plane is unreachable.

Because that development fallback is in the source file, in git history and in every deployment archive built from them, it is not a secret - so production refuses to use it rather than merely warning about it:

- At start-up the platform checks every SUPER_ADMIN account and loudly reports any that still authenticates with the published fallback credential.
- A sign-in for such an account is **rejected in production** with `OPERATOR_DEFAULT_PASSWORD`, even though the password is correct. The message tells the operator to set `PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD` to a private credential and restart.
- Supplying `PLATFORM_ADMIN_PASSWORD` is authoritative: on the next start the stored hash is rewritten whenever it no longer matches, and the account's live sessions are revoked as part of that, which makes rotating a compromised operator credential a configuration change and a restart rather than a database edit.
- The same rotation is available from the console itself, from **Reset password** on an operator row, for teams who would rather not touch the environment.

The seed script creates the same account plus the four default Platform Plans in a fresh database, so a first-time install and a live upgrade end up in the same place.

## 36. Service Levels, Error Budgets and Network Defense

Everything in this section is measured rather than asserted. The uptime a merchant is
billed against, the credit the platform owes, and the ceiling a hostile address meets all
come from the same ledger, which the server keeps by itself.

### 36.1 What the platform promises

The Service Level Agreement (`/legal/sla`, linked from the footer and the Compliance
Center) publishes four objectives over a rolling 30-day window:

- **Availability — 99.9%**: the share of *eligible* requests that were not answered by a
  server-side failure.
- **Latency — 99%**: the share of requests answered inside the p95 budget, 400 ms by
  default.
- **Payment success — 99.5%**: the share of payment attempts that reached a terminal answer
  rather than being lost. A card its issuer refuses **is** such an answer, so declines count
  here as successes; that is why this is a separate objective rather than part of
  availability, and why a bad-card day costs revenue without costing error budget. What does
  count against it is an attempt nobody answered at all: a gateway that timed out,
  credentials that were rejected, an integration that errored. Declines are still reported
  apart from failures, in the payment outcomes exposed by `/api/metrics`, so a real problem
  hiding behind a falling number — expired credentials, a provider incident, a payment method
  mis-configured for the country — is never confused with customers simply having poor cards.
- **Outside-in availability — 99.9%**: independent probes reaching the service from outside
  our own network (section 36.5).

The exact arithmetic — including what makes a request "bad" — is in the agreement, and the
console shows the same numbers. These are not marketing figures the code cannot reproduce:
a test compares every number in the SLA and MSA text against the server's own defaults and
fails the build if one drifts.

**What is deliberately not counted.** Traffic that exists only to check on the system
(`/api/health`, `/api/ready`, `/api/metrics` and their `/api/v1` twins) and requests the
platform refused with 429 while protecting everyone else. Each response is classified once,
at the moment it finishes, so a monitor polling every second cannot inflate availability and
a throttled attacker cannot depress it. A minute with no eligible traffic counts as healthy
rather than as a breach — the platform is not penalised for a quiet night.

### 36.2 Reading the SLO & Error Budget tab (System page)

Platform operators only; a merchant session gets a short explanation instead, because
service levels describe the platform as a whole rather than one store.

- **Window switch (7-day / 30-day)** and a "Rolled up …" stamp. Samples are written every
  minute and rolled up hourly, so a freshly deployed platform legitimately shows nothing for
  the first hour.
- **One card per objective** — the measured percentage, the objective, how many events were
  counted and how many were bad, the error budget left as a bar (green, amber below a
  quarter, red at zero), and the burn rate over the last hour and the last six hours.
- **Burn-rate alerts** appear in an amber banner while they are firing: 14.4× over an hour
  is a page, 6× over six hours is a ticket. Both thresholds and the objectives themselves
  are configuration, so the promise can be tightened or relaxed without a code change — and
  the legal text has to be reissued when it is.
- **Live request path** — requests in flight, event-loop lag and the measurement classes,
  so the ratio can be traced back to what produced it.
- **Outside-in monitoring** — the latest independent probes, their latency, and which checks
  failed when one did not pass.
- **Incidents** — record severity, summary, cause and the window it ran. Its duration is
  folded into the availability figure the credit ladder is read from, unless the operator
  explicitly marks the incident as not Service downtime (a provider-side failure, which the
  agreement excludes). An incident that says nothing is counted: silence is never the cheap
  option.
- **SLA service credits** — what the ladder says is owed and where each one stands
  (proposed → approved → applied).

An error budget is not permission to be down. It is the shared measure that decides whether
a bad hour is noise or a breach; once it is spent, the correct response is to stop risky
deploys until the window rolls forward, not to argue about the arithmetic.

### 36.3 Network defense (Fraud page → Network defense)

Rate limiting used to be one fixed number per minute. It is now a decision per address:

- **Live policy** shows what is actually in force — whether the adaptive ceiling is on,
  whether automatic blocking is enabled, the scores that escalate an address
  (suspect → throttle → block), the score half-life, how long a block is held, each
  detector's threshold, and the per-level ceiling multipliers.
- **Highest-signal addresses** ranks the addresses in the current window by requests,
  failures, distinct accounts touched, probe scanning, and how close they are running to
  their own ceiling.
- **Anomaly alerts** come from seven detectors: password brute force, credential spread
  across accounts, many addresses on one account, scanner probing, traffic bursts measured
  against a learned baseline, a new jurisdiction combined with failures, and ceiling
  stress. Each is resolvable, and resolution is recorded.
- **Verdicts** list every address with a standing decision. An operator can pin a throttle
  or a block with a note and a duration, or lift one. Pinning takes effect on the next
  refresh, so the console re-reads the real verdicts rather than a cache.
- **Blocklist export** — Copy or `.txt`. That list is what the edge synchroniser publishes
  to the WAF/CDN, so a hostile address is refused before it ever reaches the application.

Automatic blocking is **off** by default: the platform reduces an address's ceiling until a
human pins a verdict or the address repeatedly offends with the feature switched on. That
choice is deliberate — blocking a real merchant who happens to share an office's egress
address is exactly the failure the availability objective measures.

### 36.4 When the app says "Rate limited"

A throttled response carries `Retry-After`, and the app obeys it: it waits the interval the
server asked for, replays a safe request up to twice, and keeps one cooldown per area of the
API so a throttled report export never freezes the register. You see
"Rate limited (server asked) — retrying in Ns" instead of a wall of failures, and normal
service resumes on the first success. A sale that cannot be sent is kept locally and
replayed rather than lost (section 18).

If a legitimate client of yours keeps getting throttled — a bulk importer, or kiosks behind
one address — the answer is the allow-list or a per-customer exception, not turning the
defense off. Those knobs live in the deployment's environment (`IP_ALLOWLIST_CIDRS`,
`RATE_LIMIT_MAX_PER_MIN`, `ADAPTIVE_RATE_ENABLED`), each documented in `.env.example`; an
empty value means "use the default", never "zero".

### 36.5 Evidence from outside the platform

A service that looks healthy on its own machine and cannot be reached from the internet is
down. So a probe runs from outside the platform's network on a schedule and checks DNS, the
TLS certificate's remaining validity, the API probes, the browser's first request, a deep
link, that unknown API routes still answer JSON, compression and the security headers — then
reports the result into the probe ledger that feeds the outside-in objective. The ingest
endpoint accepts nothing until a shared token is configured, so nobody can manufacture
uptime, and the checks that matter gate the run's verdict: a probe that could not reach the
API reports a failure rather than a quiet success.

## 37. Payments Operations (Card Acquiring Depth)

Section 14 covers taking a payment. Once you process real volume, the work moves
around the payment: qualifying for the cheapest interchange a business card
allows, answering a dispute before it becomes a chargeback, deciding when and
where your money is paid out, and — if you have the relationship — routing to
more than one acquirer. These eleven screens live under the **Payments** group in
navigation and are written for a manager or owner, not a cashier. Where a screen
only works with a live provider configured, it says so; without credentials every
one still runs against the built-in simulator so you can learn the workflow.

> What this is **not**: Unified POS is not a payment facilitator and does not hold
> funds. It routes to your own Stripe or Adyen (or a supported terminal) and
> records what that provider tells it. It will never invent an approval code, a
> cryptogram, or an interchange discount a card brand does not actually offer.

### 37.1 Processing & Level 2/3 interchange (Processing page)

Business-to-business cards (Visa Business, Mastercard World, corporate purchasing
cards) are billed higher than consumer cards precisely because the acquirer cannot
tell an office-supply run from a personal splurge. Sending the tax, invoice,
customer and line-item detail — **Level 2**, and **Level 3** when the itemised
lines go too — moves the transaction into a lower interchange band.

- **Plans & estimates** show your modelled cost per transaction by card type and
ticket size, and let you compare processing plans.
- **Level 2/3 data savings** panel: enter an amount, card brand, card type and how
much commercial detail you can actually capture, then choose **Assess**. The
screen reports the best level the data supports, the modelled saving in basis
points and currency, exactly which fields are still **missing**, and whether the
upload is *worth collecting at all* (it will honestly tell you an Amex or debit
card earns nothing here).
- On a real charge the same assessment drives the wire: **Adyen** receives the
line items and tax/invoice fields natively, but **only when the payload fully
qualifies**; **Stripe** has no line-item field, so the summary is kept in the
transaction metadata for your acquirer's B2B programme and the dispute record.
A half-filled Level-2 submission is never sent, because it bills at the
Level-1 rate anyway and only burns the attempt.

### 37.2 Stored cards and mandates (Card Vault page)

Cards on file are tokenised by your provider — the raw number never touches this
server (SAQ-A scope). This screen lists the stored methods and the **mandates**
behind them. A customer-initiated transaction (CIT) that raises consent for later
merchant-initiated charges (MIT) is where the recurring relationship is legally
established; on Adyen in the EEA/UK for a euro card, the first such charge is
forced through 3-D Secure, and you will see the mandate carry that proof.
Revoking a card detaches the token so a cancelled consent truly stops working.

### 37.3 Fee programs (Fee Programs page)

Configure surcharging, cash discounting and dual pricing where your region and
card rules allow it. Each program declares how the fee is disclosed and applied so
the receipt and the settlement stay consistent. Surcharging is regulated in some
markets — the program records your chosen posture rather than assuming it is
lawful everywhere.

### 37.4 Tender rules (Tenders page)

Benefit and restricted tenders — SNAP, WIC, FSA/HSA — plus cash back and cheque
acceptance. A benefit transaction can be split across eligible and ineligible
items, and the rules decide what may be paid how (for example, SNAP cash
conversion is checked before the general tender allow-list, and an unknown
account age on a cheque is not silently treated as brand-new). Eligibility that
is genuinely unavailable reads as unavailable, not as a zero that lets anything
through.

### 37.5 Disputes & representment (Disputes page)

When a cardholder disputes a charge, this is the case file: triage the reason
codes, assemble the evidence packet (receipt, mandate, delivery proof, the Level
2/3 detail where it helps), submit a representment and track the outcome. A
dispute you answer well is money you keep; the page is built so the packet you
send to the acquirer matches what the transaction actually was.

### 37.6 Pre-dispute alerts (Pre-Dispute page)

Ethoca- and RDR-style alerts arrive **before** a chargeback and give you the
chance to refund voluntarily and avoid the dispute fee and the ratio hit. Alerts
are matched to the original payment (an Account Reference Number is trusted first,
then a scored heuristic) and can auto-refund within your rules. **Get webhook
secret** mints a signing secret unique to your store, shown once, that your alert
provider uses so a callback can be verified as genuinely yours rather than
accepted on trust.

### 37.7 Payout operations (Payout Ops page)

Control when and how the money that has settled reaches your bank: payout
schedules with a holiday roll, named destinations, a rolling reserve released
oldest-held-first, and retry handling for a failed payout. A reserve that has not
yet been earned is shown as held, not as spendable.

### 37.8 Acquirer routing & failover (Acquirers page)

If you process with more than one acquirer, this is the catalogue, the routing
table and the health board. When a route fails it enters a cooldown it cannot
instantly re-enter, so a tripped acquirer is genuinely given time to recover
instead of being hammered on the very next sale.

### 37.9 Merchant onboarding (Onboarding page)

Know-your-business intake: entity and MCC selection, ownership and control-person
capture, and an underwriting decision with the factors that produced it. The
risk-tier floor is applied only where the MCC genuinely warrants it, and a re-check
is scheduled from the screening date, not from an assumption.

### 37.10 Terminal fleet (Terminal Fleet page)

Your physical readers, tracked: SKU catalogue, intake of new units, heartbeat
(status and last-seen), warranty state and RMA case handling. Break-even on a
leased cohort is recomputed as units move between leased and purchased.

### 37.11 Channel partners & residual (Partners page)

For ISOs, agents and ISV marketplace partners: residual income accrued from the
volume you introduced, and ISV revenue-share events. A partner can carry its own
**chargeback fee** and **rolling reserve** that override the platform-wide policy,
so a negotiated deal is honoured in the arithmetic (gross → chargeback clawback →
after-clawback → reserve held → net) rather than only in a contract nobody
computes against.

## 38. Getting Help

- Use this manual at any time from the footer link: User Manual (PDF).
- Review the legal and policy documents from the footer and the Compliance Center.
- Contact support for assistance with your account, integrations or hardware.

> Thank you for choosing Unified POS. We are proud to power your business, everywhere in the world.
