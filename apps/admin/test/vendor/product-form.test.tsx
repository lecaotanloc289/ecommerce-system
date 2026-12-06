import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocaleStore } from '@/i18n/use-locale';
import { ProductForm } from '@/pages/vendor/product-form';
import { emptyProductForm, emptyVariant } from '@/pages/vendor/product-form-model';

const id = (suffix: string) => `01JC${suffix.padStart(22, '0')}`;

function renderForm(overrides: Partial<Parameters<typeof ProductForm>[0]> = {}) {
  const onSubmit = vi.fn();
  const initial = {
    ...emptyProductForm('VND'),
    nameVi: 'Áo thun',
    slugVi: 'ao-thun',
    nameEn: 'T-shirt',
    slugEn: 't-shirt',
    categoryIds: [id('C1')],
    variants: [
      {
        ...emptyVariant(),
        id: id('V1'),
        sku: 'TS-1',
        price: '150000',
        stock: '5',
        stockReserved: 3,
      },
    ],
  };
  render(
    <ProductForm
      initial={initial}
      categories={[{ id: id('C1'), name: 'Clothes', depth: 0 }]}
      isNew={false}
      readOnly={false}
      submitting={false}
      onSubmit={onSubmit}
      uploadImage={() => Promise.resolve('media/x.png')}
      {...overrides}
    />,
  );
  return onSubmit;
}

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));

describe('<ProductForm>', () => {
  it('submits a valid product', async () => {
    const onSubmit = renderForm();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('shows a linked category the picker no longer offers (archived) and lets the vendor drop it', async () => {
    // Radix Checkbox measures its bubble input with ResizeObserver, which jsdom lacks.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const onSubmit = renderForm({
      initial: {
        ...emptyProductForm('VND'),
        nameVi: 'Áo thun',
        slugVi: 'ao-thun',
        nameEn: 'T-shirt',
        slugEn: 't-shirt',
        categoryIds: [id('C1'), id('ARCH1')],
        variants: [{ ...emptyVariant(), sku: 'TS-1', price: '150000', stock: '5' }],
      },
    });
    const hidden = screen.getByRole('checkbox', {
      name: 'Category no longer offered (…0ARCH1) — untick to remove it',
    });
    await userEvent.click(hidden);
    expect(screen.queryByText(/Category no longer offered/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ categoryIds: [id('C1')] });
    vi.unstubAllGlobals();
  });

  it('blocks stock below the reserved quantity and says how many are reserved', async () => {
    const onSubmit = renderForm();
    expect(screen.getByText('3 reserved by open orders')).toBeTruthy();
    const stock = screen.getByLabelText('Stock on hand');
    await userEvent.clear(stock);
    await userEvent.type(stock, '2');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Stock cannot be below the 3 units reserved.')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('requires the English name', async () => {
    const onSubmit = renderForm();
    const [, nameEn] = screen.getAllByLabelText('Name');
    if (!nameEn) throw new Error('English name field missing');
    await userEvent.clear(nameEn);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findAllByText('This field is required.')).length).toBeGreaterThan(0);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('quick stock update is disabled below reserved and sends the variant id otherwise', async () => {
    const onQuickStock = vi.fn();
    renderForm({ onQuickStock });
    const button = screen.getByRole('button', { name: 'Update stock of TS-1' });
    const stock = screen.getByLabelText('Stock on hand');
    await userEvent.clear(stock);
    await userEvent.type(stock, '2');
    expect(button.hasAttribute('disabled')).toBe(true);
    await userEvent.clear(stock);
    await userEvent.type(stock, '9');
    await userEvent.click(button);
    expect(onQuickStock).toHaveBeenCalledWith(id('V1'), 9);
  });

  it('image controls never submit the product form', async () => {
    const onSubmit = renderForm();
    await userEvent.click(screen.getByRole('button', { name: 'Add images' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('read-only (BLOCKED) has no save button and disabled fields', () => {
    renderForm({ readOnly: true });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByLabelText('Stock on hand').hasAttribute('disabled')).toBe(true);
    expect(screen.getByLabelText('Max per customer').hasAttribute('disabled')).toBe(true);
  });

  it('explains the max per customer: empty = no limit, unpaid orders count, cancelled do not', () => {
    renderForm();
    expect(screen.getByText(/leave empty for no limit/)).toBeTruthy();
    expect(
      screen.getByText(/unpaid ones included; cancelled or refunded orders do not/),
    ).toBeTruthy();
    // The hint is the field's accessible description, the error replaces it once shown.
    const field = screen.getByLabelText('Max per customer');
    expect(screen.getByRole('textbox', { description: /leave empty for no limit/ })).toBe(field);
  });

  it('announces the max per customer error with the field', async () => {
    renderForm();
    await userEvent.type(screen.getByLabelText('Max per customer'), '0');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Enter a whole number from 1 to 999, or leave it empty.');
    const field = screen.getByLabelText('Max per customer');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(
      screen.getByRole('textbox', {
        description: 'Enter a whole number from 1 to 999, or leave it empty.',
      }),
    ).toBe(field);
  });

  it('submits the max per customer and refuses one out of range', async () => {
    const onSubmit = renderForm();
    const field = screen.getByLabelText('Max per customer');
    await userEvent.type(field, '1000');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Enter a whole number from 1 to 999, or leave it empty.'),
    ).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
    await userEvent.clear(field);
    await userEvent.type(field, '2');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ maxPerCustomer: 2 }));
  });
});
