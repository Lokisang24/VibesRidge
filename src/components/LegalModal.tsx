import React from 'react';
import { X } from 'lucide-react';

export type LegalDocType = 'terms' | 'privacy' | 'host_agreement' | 'refund';

interface LegalModalProps {
  doc: LegalDocType | null;
  onClose: () => void;
}

const DOC_CONTENT: Record<LegalDocType, { title: string; sections: Array<{ heading: string; body: string }> }> = {
  terms: {
    title: 'Terms of Use — VibesRidge',
    sections: [
      {
        heading: '1. Platform Role',
        body: 'VibesRidge provides event discovery, mobile money ticket checkout, QR ticket issuance, and gate check-in software for events hosted across Lesotho. Each event is organised and fulfilled independently by its verified Host.',
      },
      {
        heading: '2. Currency & Service Fees',
        body: 'All ticket prices and fees are denominated in Lesotho Loti (LSL, M). Paid tickets carry a transparent buyer service fee (greater of M5.00 or 8% per ticket). Free tickets carry zero buyer service fee.',
      },
      {
        heading: '3. Ticket Validity',
        body: 'Each issued ticket grants entry to one named holder via a unique reference code and 128-bit QR token. Duplicate or tampered QR codes are rejected at the gate.',
      },
    ],
  },
  privacy: {
    title: 'Privacy Policy (Lesotho Data Protection Act 2011)',
    sections: [
      {
        heading: '1. Data We Collect',
        body: 'We collect only what is required to issue tickets and pay verified hosts: your full name, email address, Lesotho mobile money number, and (for hosts only) National ID or Passport photo stored privately for admin verification.',
      },
      {
        heading: '2. Row-Level Access & Protection',
        body: 'Your orders, tickets, and phone number are never visible to other attendees. Gate staff see only ticket holder names, ticket types, and reference codes — never buyer phone numbers or payment totals.',
      },
      {
        heading: '3. Account Deletion',
        body: 'You may request account deletion from your Profile screen at any time once pending orders are settled.',
      },
    ],
  },
  host_agreement: {
    title: 'Host Agreement',
    sections: [
      {
        heading: '1. Host Responsibility',
        body: 'The verified Host is solely responsible for event permits, venue safety, crowd control, wristbands/stamps if re-entry is enabled, and honouring all valid VibesRidge tickets.',
      },
      {
        heading: '2. Listing Fees & Payouts',
        body: 'Paid events carry a M100.00 listing fee deducted from the host’s first payout (no upfront payment). Free-entry events pay M100.00 upfront unless waived by admin. Payouts are settled to the host’s verified mobile money number 48 hours after the event ends if no refund disputes are open.',
      },
      {
        heading: '3. Pricing & Quantity Integrity',
        body: 'Once ticket sales begin, a host cannot change ticket prices or reduce total ticket quantity; hosts may only increase available quantity or cancel the event.',
      },
    ],
  },
  refund: {
    title: 'Refund Policy',
    sections: [
      {
        heading: '1. Cancelled Events',
        body: 'If a host cancels an event, all buyers are eligible for a full automatic refund covering both the ticket price and buyer service fee, processed through the admin refund queue.',
      },
      {
        heading: '2. Non-Refundable Tickets',
        body: 'Unless an event is cancelled by the host, tickets are non-refundable once payment is confirmed by M-Pesa or EcoCash.',
      },
      {
        heading: '3. Pending / Unresolved Payments',
        body: 'If money leaves your mobile wallet without instant ticket confirmation, do not pay again. Our reconciliation check verifies the transaction automatically and admin resolves stuck orders.',
      },
    ],
  },
};

export const LegalModal: React.FC<LegalModalProps> = ({ doc, onClose }) => {
  if (!doc) return null;
  const content = DOC_CONTENT[doc];

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-0 md:p-4">
      <div className="vr-color-transition w-full max-w-xl max-h-[85vh] overflow-y-auto rounded-t-2xl md:rounded-xl bg-[var(--vr-surface-elevated)] border border-[var(--vr-border)] p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center justify-between gap-4 pb-4 border-b border-[var(--vr-divider)]">
          <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">{content.title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close legal document"
            className="vr-control-transition min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-[var(--vr-text-secondary)] hover:bg-[var(--vr-surface-secondary)] hover:text-[var(--vr-text-primary)] shrink-0"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-5 space-y-5">
          {content.sections.map((s) => (
            <div key={s.heading}>
              <h3 className="text-sm font-semibold text-[var(--vr-text-primary)]">{s.heading}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--vr-text-secondary)]">{s.body}</p>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="vr-control-transition mt-6 w-full min-h-[42px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
        >
          Close
        </button>
      </div>
    </div>
  );
};
