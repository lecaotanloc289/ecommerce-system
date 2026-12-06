import type { Metadata } from 'next';
import { createWebTranslator, type AppLocale } from '@repo/i18n';
import { Alert, AlertDescription } from '@repo/ui';
import { Link } from '@/i18n/navigation';
import { LEGAL_PAGES, RELATED_PAGES, legalContent, type LegalPageId } from '@/lib/legal';
import { Container } from '../layout/container';

/** `generateMetadata` of a legal page: title + description from its copy. */
export function legalMetadata(locale: AppLocale, page: LegalPageId): Metadata {
  const t = createWebTranslator(locale);
  const content = legalContent(locale, page);
  return { title: `${content.title} | ${t('common.brand')}`, description: content.description };
}

/**
 * A legal / help page (decision G8): draft notice, contents list with anchors (`#<section id>`),
 * the sections and links to related pages. Server component, reads nothing from the request, so
 * every page is prerendered for both locales.
 */
export function LegalPage({ locale, page }: { locale: AppLocale; page: LegalPageId }) {
  const t = createWebTranslator(locale);
  const content = legalContent(locale, page);
  return (
    <Container as="section" className="py-10 lg:py-14">
      <article className="mx-auto flex max-w-3xl flex-col gap-8">
        <header className="flex flex-col gap-3">
          <h1 className="font-heading text-h3 font-bold tracking-tight text-text-primary">
            {content.title}
          </h1>
          <p className="text-body-s text-text-muted">{t('legal.updated')}</p>
          <Alert variant="warning">
            <AlertDescription>{t('legal.draftNotice')}</AlertDescription>
          </Alert>
          <p className="text-body-l text-text-body">{content.intro}</p>
        </header>

        <nav aria-label={t('legal.onThisPage')} className="rounded-md bg-bg-muted/60 p-4">
          <h2 className="mb-2 text-body-m font-semibold text-text-primary">
            {t('legal.onThisPage')}
          </h2>
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-body-m">
            {content.sections.map((section) => (
              <li key={section.id}>
                <a href={`#${section.id}`} className="text-brand-text hover:underline">
                  {section.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        {content.sections.map((section) => (
          <section key={section.id} id={section.id} className="scroll-mt-24">
            <h2 className="mb-3 font-heading text-h5 font-semibold text-text-primary">
              {section.title}
            </h2>
            <div className="flex flex-col gap-3 text-body-m leading-relaxed text-text-body">
              {section.paragraphs.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </div>
          </section>
        ))}

        <footer className="border-t border-border-faint pt-6">
          <h2 className="mb-3 text-body-m font-semibold text-text-primary">{t('legal.related')}</h2>
          <ul className="flex flex-wrap gap-x-6 gap-y-2 text-body-m">
            {RELATED_PAGES[page].map((related) => (
              <li key={related}>
                <Link href={LEGAL_PAGES[related]} className="text-brand-text hover:underline">
                  {t(`legal.nav.${related}`)}
                </Link>
              </li>
            ))}
          </ul>
        </footer>
      </article>
    </Container>
  );
}
