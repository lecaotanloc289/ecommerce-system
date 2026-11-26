'use client';

import { ShieldCheck, Headphones, Truck, CreditCard } from 'lucide-react';
import { Container } from '../layout/container';
import { useT } from '../../i18n/use-locale';
import type { WebMessageKey } from '../../i18n/use-locale';

const items: { icon: typeof Truck; title: WebMessageKey; desc: WebMessageKey }[] = [
  { icon: Truck, title: 'benefit.shipping', desc: 'benefit.shippingDesc' },
  { icon: ShieldCheck, title: 'benefit.moneyGuarantee', desc: 'benefit.moneyGuaranteeDesc' },
  { icon: Headphones, title: 'benefit.support', desc: 'benefit.supportDesc' },
  { icon: CreditCard, title: 'benefit.payment', desc: 'benefit.paymentDesc' },
];

/**
 * Trust-strip (Elements/Benefit/001). Static copy with no figures: the platform has no
 * marketplace-wide free-shipping rule (each vendor prices its own shipping).
 */
export function BenefitBar() {
  const t = useT();
  return (
    <section className="border-y border-border-faint bg-bg-muted/30">
      <Container className="grid grid-cols-2 gap-6 py-8 lg:grid-cols-4">
        {items.map(({ icon: Icon, title, desc }) => (
          <div key={title} className="flex items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand-text">
              <Icon className="size-5" />
            </span>
            <div className="min-w-0">
              <p className="truncate text-body-m font-semibold text-text-primary">{t(title)}</p>
              <p className="truncate text-body-s text-text-muted">{t(desc)}</p>
            </div>
          </div>
        ))}
      </Container>
    </section>
  );
}
