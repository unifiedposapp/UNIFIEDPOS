// ═══════════════════════════════════════════════════════════════
// LEGAL CONTENT — Privacy Policy, Terms of Use & Copyright
// Rendered by LegalPage and referenced by LegalFooter.
// ═══════════════════════════════════════════════════════════════

export const COMPANY = 'Unified POS';
export const PARENT_COMPANY = 'Glorified Technology Solution (GTS)';

/** Exact copyright line requested — do not alter wording. */
export const COPYRIGHT =
  'Copyright by Unified POS. All Rights Reserved. A Division of Glorified Technology Solution (GTS).';

export const LEGAL_LAST_UPDATED = 'November 1, 2026';

export const CONTACT_EMAIL = 'legal@unifiedpos.com';
export const SUPPORT_EMAIL = 'support@unifiedpos.com';

export interface LegalSection {
  heading: string;
  body: string[];
  bullets?: string[];
}

export interface LegalDocument {
  slug: string;
  title: string;
  intro: string;
  sections: LegalSection[];
}

export const PRIVACY_POLICY: LegalDocument = {
  slug: 'privacy',
  title: 'Privacy Policy',
  intro:
    'Unified POS ("we", "us", or "our"), a division of Glorified Technology Solution (GTS), respects your privacy. This Privacy Policy explains what information we collect, how we use it, and the choices you have when using our point-of-sale platform and related services (the "Service").',
  sections: [
    {
      heading: '1. Information We Collect',
      body: ['We collect information you provide directly and information generated as you use the Service.'],
      bullets: [
        'Account & business data: name, email, phone, business name, industry, and the worldwide address you enter in Settings.',
        'Branding assets: logos, favicons, cover graphics, brand colors, and other media you upload to customize your business.',
        'Transactional data: products, orders, customers, payments, inventory, and employee records you create within your organization.',
        'Technical data: device information, IP address, browser type, and usage logs used for security and diagnostics.',
      ],
    },
    {
      heading: '2. How We Use Your Information',
      body: ['We use collected information to operate and improve the Service, specifically to:'],
      bullets: [
        'Provide, maintain, and personalize your POS workspace and branding.',
        'Process transactions, generate receipts, and produce reports and analytics.',
        'Send service notifications such as low-stock alerts and system updates.',
        'Detect, prevent, and address fraud, abuse, and security incidents.',
        'Comply with legal, tax, and regulatory obligations across the nations we serve.',
      ],
    },
    {
      heading: '3. Data Ownership & Multi-Tenant Isolation',
      body: [
        'You retain ownership of your business data. Every record is scoped to your organization, and we enforce tenant isolation so one business cannot access another\u2019s data. We do not sell your personal or business information to third parties.',
      ],
    },
    {
      heading: '4. Sharing & Third-Party Integrations',
      body: [
        'We share information only as necessary to provide the Service. When you connect a third-party platform from the Developer Platform (payments, accounting, commerce, delivery, marketing, and similar), the data you authorize is exchanged with that provider under their own terms.',
      ],
      bullets: [
        'Service providers who host, secure, and support the platform.',
        'Integration partners you explicitly connect.',
        'Authorities where disclosure is required by law.',
      ],
    },
    {
      heading: '5. Data Retention',
      body: [
        'We retain your data for as long as your account is active or as needed to provide the Service. Financial and tax records may be retained for periods required by applicable law in your jurisdiction. You may request deletion of your organization and its data, subject to legal retention obligations.',
      ],
    },
    {
      heading: '6. Data Security',
      body: [
        'We apply administrative, technical, and physical safeguards including encrypted credentials, role-based access control, audit logging, and rate limiting. No method of transmission or storage is 100% secure, but we work to protect your information using commercially acceptable means.',
      ],
    },
    {
      heading: '7. Your Rights & Choices',
      body: ['Depending on your nation of residence, you may have the right to:'],
      bullets: [
        'Access, correct, or export your personal and business data.',
        'Restrict or object to certain processing.',
        'Request deletion of your data.',
        'Withdraw consent for optional data uses such as marketing.',
      ],
    },
    {
      heading: '8. International Transfers',
      body: [
        'The Service is designed for businesses in every nation around the world. Your information may be processed and stored in countries other than your own. By using the Service you consent to such transfers, which are carried out with appropriate safeguards.',
      ],
    },
    {
      heading: '9. Cookies & Local Storage',
      body: [
        'We use browser local storage and similar technologies to keep you signed in and remember your preferences. You can clear this data through your browser settings, though doing so may require you to sign in again.',
      ],
    },
    {
      heading: '10. Children\u2019s Privacy',
      body: [
        'The Service is intended for business use and is not directed to children. We do not knowingly collect personal information from children.',
      ],
    },
    {
      heading: '11. Changes to This Policy',
      body: [
        'We may update this Privacy Policy from time to time. Material changes will be communicated through the Service. Continued use after changes take effect constitutes acceptance of the revised policy.',
      ],
    },
    {
      heading: '12. Contact Us',
      body: [
        `Questions about this Privacy Policy can be sent to ${CONTACT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const TERMS_OF_USE: LegalDocument = {
  slug: 'terms',
  title: 'Terms of Use',
  intro:
    'These Terms of Use ("Terms") govern your access to and use of the Unified POS platform and services (the "Service"), operated by Unified POS, a division of Glorified Technology Solution (GTS). By creating an account or using the Service you agree to these Terms.',
  sections: [
    {
      heading: '1. Acceptance of Terms',
      body: [
        'You must be of legal age and authorized to bind your business to these Terms. If you use the Service on behalf of an organization, you represent that you have authority to act for that organization.',
      ],
    },
    {
      heading: '2. Accounts & Security',
      body: [
        'You are responsible for safeguarding your account credentials and for all activity under your account. You agree to notify us promptly of any unauthorized use. We support role-based access so owners can control what employees may do.',
      ],
    },
    {
      heading: '3. Permitted Use',
      body: ['You agree to use the Service only for lawful business purposes. You must not:'],
      bullets: [
        'Use the Service to process unlawful sales or violate any applicable law or regulation.',
        'Attempt to gain unauthorized access to other organizations\u2019 data or the platform\u2019s systems.',
        'Reverse engineer, decompile, or disrupt the Service or its infrastructure.',
        'Upload malicious code, infringing content, or media you do not have rights to use.',
        'Circumvent rate limits, quotas, or security controls.',
      ],
    },
    {
      heading: '4. Subscriptions, Fees & Billing',
      body: [
        'Certain features may be offered under paid plans. Fees, where applicable, are billed in advance and are non-refundable except as required by law or explicitly stated. You are responsible for any transaction fees charged by the payment providers you connect. Service credits payable under the Service Level Agreement, where it applies to your plan, are applied as described there and are not affected by this Section.',
      ],
    },
    {
      heading: '5. Your Business Content',
      body: [
        'You retain all rights to the data, branding, logos, graphics, and media you upload. You grant us a limited license to host and display that content solely to operate and provide the Service to you.',
      ],
    },
    {
      heading: '6. Intellectual Property',
      body: [
        `The Service, including its software, design, text, and the Unified POS and ${PARENT_COMPANY} marks, is owned by us and protected by intellectual property laws. Except for your business content, we retain all right, title, and interest in the Service.`,
      ],
    },
    {
      heading: '7. Third-Party Integrations',
      body: [
        'The Developer Platform lets you connect third-party services. Those services are governed by their own terms and privacy policies. We are not responsible for the availability, accuracy, or conduct of third-party providers you choose to integrate.',
      ],
    },
    {
      heading: '8. Data & Backups',
      body: [
        'You are responsible for maintaining copies of critical business records. While we operate safeguards and synchronization features, we do not guarantee that the Service will be uninterrupted or error-free.',
      ],
    },
    {
      heading: '9. Service Modifications & Availability',
      body: [
        'We may add, change, or discontinue features and may perform maintenance that temporarily affects availability. We will provide reasonable notice of material changes where practicable.',
        'Where your subscription includes a service level commitment, availability is measured and committed under our Service Level Agreement, which governs uptime measurement, error budgets and service credits and prevails over this Section 9 for those matters. See \u201cService Level Agreement\u201d and \u201cMaster Service Agreement\u201d in the legal index at the foot of this page.',
      ],
    },
    {
      heading: '10. Termination',
      body: [
        'You may stop using the Service at any time. We may suspend or terminate access if you breach these Terms or create risk for other users. Upon termination, your right to use the Service ceases, subject to applicable data-retention laws.',
      ],
    },
    {
      heading: '11. Disclaimers',
      body: [
        'THE SERVICE IS PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT WARRANTIES OF ANY KIND, WHETHER EXPRESS OR IMPLIED. WE DO NOT WARRANT THAT THE SERVICE WILL MEET YOUR REQUIREMENTS OR BE UNINTERRUPTED, SECURE, OR ERROR-FREE.',
      ],
    },
    {
      heading: '12. Limitation of Liability',
      body: [
        'TO THE MAXIMUM EXTENT PERMITTED BY LAW, UNIFIED POS AND GLORIFIED TECHNOLOGY SOLUTION (GTS) SHALL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, OR ANY LOSS OF PROFITS OR DATA, ARISING FROM YOUR USE OF THE SERVICE.',
      ],
    },
    {
      heading: '13. Indemnification',
      body: [
        'You agree to indemnify and hold harmless Unified POS, GTS, and their affiliates from claims arising out of your use of the Service, your business content, or your violation of these Terms or any law.',
      ],
    },
    {
      heading: '14. Governing Law & Disputes',
      body: [
        'These Terms are governed by the applicable laws of the jurisdiction in which your business operates. Any disputes shall be resolved in good faith, and where possible through mediation before litigation.',
      ],
    },
    {
      heading: '15. Changes to These Terms',
      body: [
        'We may update these Terms from time to time. Continued use of the Service after changes take effect constitutes acceptance of the revised Terms.',
      ],
    },
    {
      heading: '16. Contact',
      body: [
        `Questions about these Terms can be sent to ${SUPPORT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const COOKIE_POLICY: LegalDocument = {
  slug: 'cookies',
  title: 'Cookie Policy',
  intro:
    'This Cookie Policy explains how Unified POS, a division of Glorified Technology Solution (GTS), uses cookies, browser local storage and similar technologies to operate the Service, remember your preferences and understand usage.',
  sections: [
    {
      heading: '1. What Are Cookies & Similar Technologies',
      body: [
        'Cookies are small text files stored by your browser. Local storage is a comparable browser mechanism that lets a web app keep data on your device. We use these technologies to authenticate you, secure your session and remember settings.',
      ],
    },
    {
      heading: '2. Categories We Use',
      body: ['Technologies are grouped by purpose:'],
      bullets: [
        'Strictly necessary — sign-in, security and core POS operations. These cannot be disabled.',
        'Functional — remember preferences such as language, theme and saved layouts.',
        'Analytics — aggregated usage measurement to improve the product (only with consent).',
        'Marketing — product news and promotional communications (only with consent).',
      ],
    },
    {
      heading: '3. Consent & Your Choices',
      body: [
        'Where required by law (for example the EU/UK ePrivacy rules), we ask for your consent before enabling non-essential technologies. You can change or withdraw consent at any time from the Compliance Center in the app, and your choices are recorded.',
      ],
    },
    {
      heading: '4. Local Storage in the Service',
      body: [
        'We store your authentication token and basic preferences in browser local storage so you stay signed in. Clearing this data will sign you out and reset local preferences.',
      ],
    },
    {
      heading: '5. Third-Party Technologies',
      body: [
        'When you connect an integration from the Developer Platform, that provider may use its own cookies or storage under its own policies. We do not control third-party technologies.',
      ],
    },
    {
      heading: '6. Managing Cookies',
      body: [
        'Most browsers let you refuse or delete cookies and local storage through their settings. Blocking strictly-necessary technologies may prevent the Service from functioning correctly.',
      ],
    },
    {
      heading: '7. Changes & Contact',
      body: [
        `We may update this Cookie Policy periodically. Questions can be sent to ${CONTACT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const ACCESSIBILITY_STATEMENT: LegalDocument = {
  slug: 'accessibility',
  title: 'Accessibility Statement',
  intro:
    'Unified POS, a division of Glorified Technology Solution (GTS), is committed to ensuring digital accessibility for people of all abilities. We continually improve the Service so everyone can use it comfortably and independently.',
  sections: [
    {
      heading: '1. Our Commitment',
      body: [
        'We aim to conform to the Web Content Accessibility Guidelines (WCAG) 2.1 Level AA and to applicable accessibility laws such as the ADA, Section 508, EN 301 549 and the European Accessibility Act.',
      ],
    },
    {
      heading: '2. Measures We Take',
      body: ['Accessibility is considered throughout design and development:'],
      bullets: [
        'Semantic HTML structure with meaningful headings and landmarks.',
        'Labeled form fields, including international address and phone inputs.',
        'Visible focus indicators and full keyboard operability for core navigation.',
        'A contrast-aware color palette and scalable typography.',
        'Responsive layouts that work across screen sizes and zoom levels.',
      ],
    },
    {
      heading: '3. Known Limitations & Roadmap',
      body: [
        'A full conformance audit is in progress. Current focus areas include optimizing the POS product grid for keyboard-only operation, expanding screen-reader announcements for live totals, and adding captions or transcripts to any media.',
      ],
    },
    {
      heading: '4. Assistive Technology Support',
      body: [
        'The Service is designed to work with modern screen readers and browsers on desktop and mobile. If a feature does not work with your assistive technology, please contact us so we can help and improve it.',
      ],
    },
    {
      heading: '5. Feedback & Contact',
      body: [
        `We welcome your feedback on accessibility. Please report barriers to ${SUPPORT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const REFUND_POLICY: LegalDocument = {
  slug: 'refunds',
  title: 'Refund & Return Policy',
  intro:
    'This policy explains refunds for Unified POS subscriptions and describes the tools your business uses to issue refunds to your own customers. Unified POS is a division of Glorified Technology Solution (GTS).',
  sections: [
    {
      heading: '1. Subscription Refunds',
      body: [
        'Paid plans, where offered, are billed in advance. Fees are non-refundable except where required by law or explicitly stated at checkout. If you cancel, your plan remains active until the end of the current billing period.',
      ],
    },
    {
      heading: '2. Cooling-Off & Consumer Rights',
      body: [
        'Consumers in certain jurisdictions have statutory withdrawal rights (for example the 14-day distance-selling right in the EU and the UK Consumer Contracts Regulations). Where these apply and have not been waived by your use of the Service, we honor them.',
      ],
    },
    {
      heading: '3. Refunds You Issue to Customers',
      body: [
        'The Payments module lets you void, refund and process returns for sales you make. You are responsible for setting and following your own store return policy and for complying with the consumer-protection laws that apply to your business and location.',
      ],
    },
    {
      heading: '4. How to Request a Subscription Refund',
      body: [
        `To request a refund of a Unified POS subscription charge, contact ${SUPPORT_EMAIL} with your organization name and billing details. Eligible refunds are typically processed to the original payment method within a reasonable period.`,
      ],
    },
    {
      heading: '5. Chargebacks & Disputes',
      body: [
        'Please contact us before initiating a chargeback so we can resolve the issue quickly. Chargebacks and disputes are handled through your connected payment provider according to card-network rules.',
      ],
    },
    {
      heading: '6. Regional Variations',
      body: [
        'Refund and return rights vary by nation. Where local law grants you rights that differ from this policy, those rights take precedence and this policy is read subject to them.',
      ],
    },
  ],
};

export const DATA_PROCESSING_AGREEMENT: LegalDocument = {
  slug: 'dpa',
  title: 'Data Processing Agreement (DPA)',
  intro:
    'This Data Processing Agreement ("DPA") governs the processing of personal data by Unified POS, a division of Glorified Technology Solution (GTS) ("Processor"), on behalf of you, the customer ("Controller"), when you use the Service.',
  sections: [
    {
      heading: '1. Roles & Scope',
      body: [
        'You are the controller of the personal data you and your employees enter into the Service; we are a processor acting on your documented instructions. This DPA applies to all such processing and supplements the Privacy Policy and Terms of Use. Where a Master Service Agreement is in place between the parties, this DPA is incorporated into it and prevails over it with respect to personal-data processing.',
      ],
    },
    {
      heading: '2. Processor Obligations',
      body: ['We commit to:'],
      bullets: [
        'Process personal data only on your documented instructions.',
        'Ensure personnel are bound by confidentiality.',
        'Implement appropriate technical and organizational security measures.',
        'Assist you in responding to data-subject requests.',
        'Notify you of personal-data breaches without undue delay.',
        'Delete or return personal data at the end of the services, subject to legal retention.',
      ],
    },
    {
      heading: '3. Sub-Processors',
      body: [
        'We engage sub-processors (such as hosting and infrastructure providers) to deliver the Service. Integrations you connect from the Developer Platform act as your own third-party processors under their terms.',
      ],
    },
    {
      heading: '4. Security Measures',
      body: [
        'We apply measures including password hashing, token-based authentication, role-based access control, audit logging, rate limiting and encrypted transport, aligned to recognized information-security practices.',
      ],
    },
    {
      heading: '5. Data-Subject Requests',
      body: [
        'The Compliance Center provides self-service tools to export personal data and to submit deletion requests, helping you meet access, portability and erasure obligations under laws such as the GDPR and CCPA.',
      ],
    },
    {
      heading: '6. International Transfers',
      body: [
        'Personal data may be transferred to countries outside your own. Where required, transfers are made under appropriate safeguards such as Standard Contractual Clauses or equivalent mechanisms.',
      ],
    },
    {
      heading: '7. Term & Contact',
      body: [
        `This DPA remains in effect for as long as we process your personal data. Questions can be sent to ${CONTACT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const SERVICE_LEVEL_AGREEMENT: LegalDocument = {
  slug: 'sla',
  title: 'Service Level Agreement (SLA)',
  intro:
    `This Service Level Agreement ("SLA") defines the availability and performance commitments Unified POS, a division of ${PARENT_COMPANY} ("we", "us"), makes for the Service, how those commitments are measured, and the service credits payable when they are not met. It applies to subscriptions on the Enterprise plan and to any other plan where a service level commitment is expressly agreed in your Master Service Agreement. Capitalized terms not defined here have the meaning given in the Terms of Use and the Master Service Agreement.`,
  sections: [
    {
      heading: '1. Service Levels',
      body: ['We commit to the following monthly service levels, measured over each calendar month:'],
      bullets: [
        'Availability Service Level: at least 99.9% Monthly Uptime Percentage for the Service.',
        'Latency Service Level: at least 99% of eligible API requests served in a total response time of 400 ms or less (reported as the 95th percentile).',
        'Payment Availability Service Level: at least 99.5% of payment requests initiated through the Service reaching a terminal, non-infrastructural state (approved, declined, or cleanly failed over) rather than being lost.',
      ],
    },
    {
      heading: '2. How We Measure',
      body: [
        'Monthly Uptime Percentage is the share of eligible requests in a calendar month that were not answered by a server-side failure. It is derived from a per-minute service-level ledger maintained by the platform and is independently cross-checked against outside-in probes of the public endpoints from external observation points; both sources are combined conservatively, so the lower of the two availability figures governs. Health, readiness, metrics and other monitoring endpoints are excluded from measurement, as are requests rejected by rate limiting or by our abuse-prevention controls.',
        'A minute in which the Service records no traffic is treated as healthy and is never counted as downtime. Downtime confirmed through a logged incident is folded into the same calculation so that outages are never under-counted.',
        'Payment Availability is measured over the payment requests the platform submits to its configured card processor. A request counts as met when the processor returned any terminal answer, including a refusal by the card\'s issuer, and as unmet only where no answer was returned at all: the request was lost, timed out, or was rejected before it reached a decision. Cash, gift-card and other on-ledger methods settle inside the platform and are outside this measurement. An issuer refusal is therefore reported separately from a failed payment and consumes no error budget; where a shortfall is caused by a processor-side event, Section 4 excludes it and an administrator records the corresponding incident as not eligible for Service credits.',
        'The resulting figures are reported on the platform reliability dashboard, together with the remaining error budget, and each material shortfall is recorded as an incident with its own start and end time.',
      ],
    },
    {
      heading: '3. Error Budget and Proactive Notification',
      body: [
        'The 99.9% Availability Service Level leaves an error budget of 0.1% of the month, which is approximately 43 minutes of allowable unavailability in a 30-day period. We monitor the budget burn rate continuously and use a multi-window scheme: sustained consumption at 14.4 times the nominal rate over one hour raises a critical alert, and 6 times the nominal rate over six hours raises a warning. In practice this means we are usually notified of degradation before your error budget is exhausted, and we will use reasonable efforts to notify you of an incident affecting your organization through the Status notifications and in-app alerts available to your administrators.',
      ],
    },
    {
      heading: '4. Exclusions',
      body: ['Unavailability or slowness caused by any of the following is not counted against the service levels:'],
      bullets: [
        'Scheduled maintenance announced in advance and performed within the announced window.',
        'Events outside our reasonable control, including force majeure, carrier or internet-exchange failures, and regional cloud-provider outages that affect the underlying infrastructure.',
        'Your own systems, network, credentials, configuration, browser or point-of-sale hardware, including receipt printers and card readers.',
        'Third-party services you connect from the Developer Platform, including payment providers, acquirers and issuers; provider-side downtime is not our downtime.',
        'Usage that exceeds the documented API limits for your plan, or that is blocked by our security controls because it appears to be abusive, fraudulent or otherwise in breach of the Terms of Use.',
        'Suspension or termination of your account in accordance with the Terms of Use or the Master Service Agreement.',
      ],
    },
    {
      heading: '5. Service Credits',
      body: [
        'If the Monthly Uptime Percentage for a calendar month falls below the Availability Service Level, you may claim a service credit calculated on the fees actually paid for the Service in that month, or on the standard monthly fee for your plan where the month carried no charge. The credit tiers are set out in Section 6.',
      ],
    },
    {
      heading: '6. Credit Tiers',
      body: ['Applied to the monthly fee basis described in Section 5:'],
      bullets: [
        'Monthly Uptime Percentage of 99.9% or higher: service level met, no credit due.',
        'Below 99.9% but at least 99.0%: 10% credit.',
        'Below 99.0% but at least 95.0%: 25% credit.',
        'Below 95.0%: 50% credit.',
      ],
    },
    {
      heading: '7. Latency Credits',
      body: [
        'A breach of the Latency Service Level in two consecutive calendar months entitles you to a 5% credit for the second month, provided the Availability Service Level was itself met in that month. Latency and availability credits are not cumulative for the same month beyond the single highest credit that applies.',
      ],
    },
    {
      heading: '8. How to Claim',
      body: [
        `Credits are not automatic and must be requested. Send a claim to ${SUPPORT_EMAIL} from an administrator address on your account within thirty (30) days after the end of the affected calendar month, identifying the organization, the month claimed and, if you assert a different measurement than ours, the data relied on. We will reconcile your claim against the measured record for that month and confirm the outcome in writing. Where the measured shortfall is confirmed we will apply the credit without requiring further proof.`,
      ],
    },
    {
      heading: '9. Form and Cap of Credits',
      body: [
        'Service credits are applied against future invoices, or refunded at the end of the subscription term if no future invoice will be issued. The total credits payable in respect of any calendar month will not exceed the fees paid for the Service in that month. Credits are your sole and exclusive remedy for our failure to meet the service levels in this SLA.',
      ],
    },
    {
      heading: '10. Reporting and Transparency',
      body: [
        'We do not ask you to take the numbers on faith. Every figure underlying this SLA is produced by measurement rather than assertion, and incidents recorded against your organization, together with the credit proposals they generate, are visible to your administrators and to our platform operators in the same system of record used to compute these commitments.',
      ],
    },
    {
      heading: '11. Changes to this SLA',
      body: [
        'We may update this SLA to reflect changes to the architecture, the measurement methodology, or the commitments we can confidently make. No change will reduce a credit already accrued or retroactively lower the service level for a month already begun. Material changes are communicated in advance through the Service.',
      ],
    },
    {
      heading: '12. Contact',
      body: [
        `Questions about this SLA, incident reports and credit claims can be sent to ${SUPPORT_EMAIL}. Legal questions about it can be sent to ${CONTACT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const MASTER_SERVICE_AGREEMENT: LegalDocument = {
  slug: 'msa',
  title: 'Master Service Agreement (MSA)',
  intro:
    `This Master Service Agreement ("Agreement") is entered into between ${PARENT_COMPANY}, trading as Unified POS ("Provider"), and the business or organization subscribing to the Service ("Customer", "you"). It is the governing contract between the parties where a subscription is procured under an enterprise, negotiated or order-form arrangement, and it frames how the Terms of Use, Privacy Policy, Data Processing Agreement and Service Level Agreement fit together.`,
  sections: [
    {
      heading: '1. Structure and Order of Precedence',
      body: [
        'This Agreement is the master document. The following are incorporated by reference and form part of it: the Terms of Use, the Privacy Policy, the Cookie Policy, the Data Processing Agreement ("DPA"), the Service Level Agreement ("SLA") and any Order Form or quotation expressly accepted by both parties. In the event of conflict for a Customer to which this Agreement applies, the order of precedence is: the DPA (for personal-data processing), this Agreement, the SLA, the Order Form, and then the Terms of Use.',
      ],
    },
    {
      heading: '2. Provision of the Service',
      body: [
        'Provider grants Customer a non-exclusive, non-transferable right to access and use the Service during the Term for the internal business operations of Customer\u2019s organization, in accordance with this Agreement, the Order Form and the Acceptable Use provisions of the Terms of Use. Provider may make additional modules, regions and features available, and may release updates, without altering the essential character of the Service materially for the duration of a paid period.',
      ],
      bullets: [
        'Seats, locations, registers and transaction volumes are as stated in the Order Form; additional capacity may be added at Provider\u2019s then-current rates.',
        'Customer may make the Service available to its authorized employees, agents and contractors under its own responsibility and control.',
        'Provider may substitute infrastructure or hosting arrangements of equivalent standard on notice to Customer.',
      ],
    },
    {
      heading: '3. Term, Renewal and Termination',
      body: [
        'The Agreement begins on the Effective Date stated in the Order Form and continues for the Initial Term, renewing for successive subscription periods unless either party gives notice of non-renewal at least thirty (30) days before the end of the then-current period. Either party may terminate for material breach not cured within thirty (30) days of written notice. Provider may suspend or terminate for non-payment or where continued operation would create material risk to the Service or to other customers, in accordance with the Terms of Use.',
      ],
    },
    {
      heading: '4. Fees, Invoicing and Payment',
      body: [
        'Fees are those set out in the Order Form and are billed in the currency and on the cycle stated there, in advance, unless otherwise agreed. Undisputed invoices are payable within the agreed payment terms; amounts overdue bear interest at the lesser of the maximum rate permitted by law or four percent (4%) per annum above the applicable base rate. Fees are exclusive of taxes; Customer is responsible for applicable sales, value-added, goods-and-services and similar taxes other than those levied on Provider\u2019s own income. Third-party payment-processor charges are borne by Customer. Amounts paid are non-refundable except as required by law, as stated in the Refund Policy, or as a service credit under the SLA.',
      ],
    },
    {
      heading: '5. Customer Obligations',
      body: [
        'Customer shall: ensure its use of the Service is lawful in each jurisdiction in which it transacts; keep its credentials and point-of-sale hardware secure; configure tax, fiscal and record-retention settings appropriate to its business; pay its fees when due; and not resell, host for third parties, or use the Service as the basis of a competing service. Customer is responsible for the accuracy of the records it processes and for its own employees\u2019 conduct on the platform.',
      ],
    },
    {
      heading: '6. Data Ownership, Hosting and Portability',
      body: [
        'As between the parties, Customer owns all Customer Data. Provider processes Customer Data solely to deliver the Service and as instructed by Customer under the DPA. Data residency for regulated markets is honored as configured in the region settings agreed at onboarding. Customer may export its data at any time through the Compliance Center, and on termination Provider will make Customer Data available for export for a reasonable period of at least thirty (30) days before deletion, subject to the retention carve-outs in the DPA and applicable law.',
      ],
    },
    {
      heading: '7. Confidentiality',
      body: [
        'Each party may receive non-public information about the other\u2019s business in the course of this Agreement. The receiving party shall use such information only to perform its obligations, protect it with at least the care it uses for its own confidential information of similar kind, and disclose it only to those with a need to know who are bound by comparable obligations. Confidentiality does not apply to information that is public through no fault of the receiving party, already known, independently developed, or required to be disclosed by law (in which case the receiving party shall, where lawful, give the other party prior notice). This clause survives termination for three (3) years, and indefinitely for personal data and trade secrets.',
      ],
    },
    {
      heading: '8. Security and Personnel',
      body: [
        'Provider maintains an information-security programme aligned to recognized practices, including encryption of credentials and transport, role-based access control, audit logging, abuse and anomaly controls at the network edge, backup with periodic restore testing, and personnel under confidentiality and security training. Provider shall notify Customer without undue delay, and in any event within seventy-two (72) hours of Provider becoming aware, of any confirmed security incident that affects Customer Data, and shall provide reasonable cooperation with Customer\u2019s own notification duties.',
      ],
    },
    {
      heading: '9. Intellectual Property',
      body: [
        'Provider retains all right, title and interest in the Service, its software, documentation and the Unified POS and Glorified Technology Solution marks, except for Customer Data. Feedback provided by Customer may be used by Provider without restriction. Neither party acquires any rights in the other\u2019s intellectual property other than the licenses expressly granted here.',
      ],
    },
    {
      heading: '10. Warranties and Disclaimers',
      body: [
        'Each party warrants that it has the authority to enter into this Agreement and that performance will not conflict with a third-party obligation. Provider warrants that the Service will perform materially as described in the documentation for the relevant plan, subject to the SLA. Except as expressly stated, the Service is provided without further warranties, and the disclaimers in the Terms of Use apply.',
      ],
    },
    {
      heading: '11. Limitation of Liability and Indemnities',
      body: [
        'Neither party is liable for indirect, incidental, special, consequential or punitive damages, or for lost profits or lost revenue, except in the case of breach of confidentiality, infringement of intellectual property, or Customer\u2019s payment obligations. Each party\u2019s aggregate liability under this Agreement is limited to the greater of the fees paid or payable by Customer in the twelve (12) months preceding the claim or the amount expressly agreed in the Order Form. These limits do not exclude or limit liability that cannot lawfully be limited, including for fraud, willful misconduct, death or personal injury, and Customer\u2019s obligation to pay fees due. Each party shall indemnify the other against third-party claims arising from its own breach of this Agreement or violation of law, subject to the caps above.',
      ],
    },
    {
      heading: '12. Regulated and Fiscal Requirements',
      body: [
        'Where Customer operates in a market with fiscal-receipt, e-invoicing, data-localization, payment-scheme or sector-specific requirements, Customer is responsible for identifying them, and Provider will support compliance with the profiles it has certified and documented for that market. Provider does not provide tax, legal or accounting advice, and no feature of the Service substitutes for Customer\u2019s own professional advisers.',
      ],
    },
    {
      heading: '13. Force Majeure',
      body: [
        'Neither party is liable for failure to perform caused by events beyond its reasonable control, including natural disasters, war, civil unrest, labor disputes, governmental action, widespread internet or power failures and major cloud-provider incidents, provided the affected party notifies the other promptly and uses reasonable efforts to mitigate. This does not relieve Customer of the obligation to pay for Service already delivered.',
      ],
    },
    {
      heading: '14. Assignment, Relationship and Notices',
      body: [
        'Neither party may assign this Agreement without the other\u2019s consent, except to a successor in a merger or sale of substantially all assets to which the Service relates. The parties are independent contractors and neither is an agent or partner of the other. Nothing here creates a joint venture, agency, or employment relationship. Notices to Provider should be sent to the contacts stated in the Order Form, and legal notices to ' + CONTACT_EMAIL + '; notices to Customer are effective at the contact address in the account or Order Form.',
      ],
    },
    {
      heading: '15. Governing Law and Dispute Resolution',
      body: [
        'This Agreement is governed by the laws of the jurisdiction agreed in the Order Form or, absent agreement, the jurisdiction in which Customer\u2019s organization is established, without regard to conflict-of-laws rules. The parties will first attempt resolution in good faith between senior representatives; unresolved disputes may then be referred to mediation, and thereafter to the exclusive jurisdiction of the courts of the governing law, except that either party may seek injunctive relief to protect its confidential information or intellectual property in any competent court.',
      ],
    },
    {
      heading: '16. Survival, Severability and Entire Agreement',
      body: [
        'Clauses that by their nature should survive termination\u2014including data return and deletion, confidentiality, intellectual property, accrued payment obligations, disclaimers, limitation of liability and governing law\u2014survive. If any provision is held unenforceable, the remainder continues in effect and the parties will replace the invalid provision with a valid one closest to the original intent. This Agreement together with the documents listed in Section 1 is the entire agreement between the parties regarding the Service and supersedes prior discussions, subject to the Terms of Use for self-serve subscriptions not covered by an Order Form.',
      ],
    },
    {
      heading: '17. Contact',
      body: [
        `Questions about this Agreement can be sent to ${CONTACT_EMAIL}. Operational and support matters are handled through ${SUPPORT_EMAIL}. Unified POS is a division of ${PARENT_COMPANY}.`,
      ],
    },
  ],
};

export const LEGAL_DOCS: Record<string, LegalDocument> = {
  privacy: PRIVACY_POLICY,
  terms: TERMS_OF_USE,
  cookies: COOKIE_POLICY,
  accessibility: ACCESSIBILITY_STATEMENT,
  refunds: REFUND_POLICY,
  dpa: DATA_PROCESSING_AGREEMENT,
  sla: SERVICE_LEVEL_AGREEMENT,
  msa: MASTER_SERVICE_AGREEMENT,
};

/** Order used by the footer and any legal index so links stay in sync. */
export const LEGAL_DOC_ORDER = ['privacy', 'terms', 'dpa', 'sla', 'msa', 'cookies', 'accessibility', 'refunds'];

