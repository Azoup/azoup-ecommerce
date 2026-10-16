// Cole no backend/index.js do apiconfec (depois das rotas existentes, antes do listen).

void (async () => {
  try {
    const { default: marketplaceRoutes } = await import(
      './marketplace-ecommerce/routes/marketplaceRoutes.js'
    );
    app.use('/api/marketplace', marketplaceRoutes);
  } catch (err) {
    console.error('[marketplace] Falha ao montar painel:', err.message);
  }

  try {
    const { default: ecommerceBillingRoutes } = await import(
      './marketplace-ecommerce/routes/billingRoutes.js'
    );
    app.use('/api/billing', ecommerceBillingRoutes);
  } catch (err) {
    console.error('[marketplace] Falha ao montar billing e-commerce:', err.message);
  }

  try {
    const { default: ecommerceStorageRoutes } = await import(
      './marketplace-ecommerce/routes/storageRoutes.js'
    );
    app.use('/api/ecommerce/storage', ecommerceStorageRoutes);
  } catch (err) {
    console.error('[marketplace] Falha ao montar storage e-commerce:', err.message);
  }

  if (!process.env.MARKETPLACE_WEBHOOK_SECRET?.trim()) return;
  try {
    const { default: marketplaceWebhookRoutes } = await import(
      './marketplace-ecommerce/routes/marketplaceWebhookRoutes.js'
    );
    app.use('/api/marketplace', marketplaceWebhookRoutes);
  } catch (err) {
    console.error('[marketplace] Falha ao montar webhooks:', err.message);
  }
})();
