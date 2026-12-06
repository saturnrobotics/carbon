// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { useCarbon } from "@carbon/auth";
import { useAutofillQuery } from "@carbon/form";
import { useState } from "react";
import type { z } from "zod";
import { useUser } from "~/hooks";
import type { purchaseInvoiceValidator } from "~/modules/invoicing/invoicing.models";

type PurchaseInvoiceFormValues = z.infer<typeof purchaseInvoiceValidator>;

type InvoiceSupplierState = {
  id: string | undefined;
  invoiceSupplierContactId: string | undefined;
  invoiceSupplierLocationId: string | undefined;
  currencyCode: string | undefined;
  paymentTermId: string | undefined;
};

/**
 * Resolves the native invoice form defaults when its supplier changes.
 * Document extraction is reviewed independently in the invoice document inbox.
 */
export function usePurchaseInvoiceAutoFill(
  initialValues: PurchaseInvoiceFormValues
) {
  const { carbon } = useCarbon();
  const { company } = useUser();

  const [invoiceSupplier, setInvoiceSupplier] = useState<InvoiceSupplierState>({
    id: initialValues.invoiceSupplierId,
    invoiceSupplierContactId: initialValues.invoiceSupplierContactId,
    invoiceSupplierLocationId: initialValues.invoiceSupplierLocationId,
    currencyCode: initialValues.currencyCode,
    paymentTermId: initialValues.paymentTermId
  });
  const [supplier, setSupplier] = useState<{ id: string | undefined }>({
    id: initialValues.supplierId
  });

  const onSupplierChange = (newValue: { value: string | undefined } | null) => {
    setSupplier({ id: newValue?.value });
    if (newValue?.value !== invoiceSupplier.id) {
      onInvoiceSupplierChange(newValue);
    }
  };

  // Picking an invoice supplier clears the fields that belong to the previous
  // one. Picking the same supplier again changes nothing.
  const onInvoiceSupplierChange = (
    newValue: { value: string | undefined } | null
  ) => {
    if (newValue?.value === invoiceSupplier.id) return;
    setInvoiceSupplier({
      id: newValue?.value || undefined,
      currencyCode: undefined,
      paymentTermId: undefined,
      invoiceSupplierContactId: undefined,
      invoiceSupplierLocationId: undefined
    });
  };

  // The invoice supplier's contact, location, currency and terms fill only the
  // fields still empty.
  const supplierAutofill = useAutofillQuery({
    key: ["purchase-invoice-supplier", invoiceSupplier.id],
    enabled: Boolean(invoiceSupplier.id),
    query: async () => {
      const [supplierData, paymentTermData] = await Promise.all([
        carbon
          .from("supplier")
          .select(
            "currencyCode, purchasingContactId, supplierShipping!supplierShipping_supplierId_fkey(shippingSupplierLocationId)"
          )
          .eq("id", invoiceSupplier.id ?? "")
          .eq("companyId", company.id)
          .single(),
        carbon
          .from("supplierPayment")
          .select("*")
          .eq("supplierId", invoiceSupplier.id ?? "")
          .eq("companyId", company.id)
          .single()
      ]);
      if (supplierData.error) throw supplierData.error;
      if (paymentTermData.error) throw paymentTermData.error;
      return { supplier: supplierData.data, payment: paymentTermData.data };
    },
    values: invoiceSupplier,
    fields: ({ supplier, payment }) => ({
      invoiceSupplierContactId:
        invoiceSupplier.invoiceSupplierContactId ??
        payment.invoiceSupplierContactId ??
        supplier.purchasingContactId ??
        undefined,
      invoiceSupplierLocationId:
        invoiceSupplier.invoiceSupplierLocationId ??
        payment.invoiceSupplierLocationId ??
        supplier.supplierShipping?.[0]?.shippingSupplierLocationId ??
        undefined,
      currencyCode:
        invoiceSupplier.currencyCode ?? supplier.currencyCode ?? undefined,
      paymentTermId:
        invoiceSupplier.paymentTermId ?? payment.paymentTermId ?? undefined
    }),
    onFill: (patch) => setInvoiceSupplier((prev) => ({ ...prev, ...patch }))
  });

  return {
    supplier,
    invoiceSupplier,
    setInvoiceSupplier,
    currentValues: initialValues,
    onSupplierChange,
    onInvoiceSupplierChange,
    isSupplierLoading: supplierAutofill.isFetching
  };
}
