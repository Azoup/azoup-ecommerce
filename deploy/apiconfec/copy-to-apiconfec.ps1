# Copia o backend do e-commerce para o apiconfec (um servidor só).

param(
  [Parameter(Mandatory = $true)]
  [string]$Destino
)

$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$Backend = Join-Path $Root "backend"
$DeployPkg = Join-Path $PSScriptRoot "marketplace-ecommerce"

$files = @(
  @{ Src = "routes\marketplaceWebhookRoutes.js"; Dst = "routes\marketplaceWebhookRoutes.js" },
  @{ Src = "routes\marketplaceRoutes.js"; Dst = "routes\marketplaceRoutes.js" },
  @{ Src = "routes\billingRoutes.js"; Dst = "routes\billingRoutes.js" },
  @{ Src = "routes\storageRoutes.js"; Dst = "routes\storageRoutes.js" },
  @{ Src = "middleware\requireAuth.js"; Dst = "middleware\requireAuth.js" },
  @{ Src = "lib\supabaseAdmin.js"; Dst = "lib\supabaseAdmin.js" },
  @{ Src = "lib\tokenCrypto.js"; Dst = "lib\tokenCrypto.js" },
  @{ Src = "lib\marketplaceConfig.js"; Dst = "lib\marketplaceConfig.js" },
  @{ Src = "lib\marketplaceIntegration.js"; Dst = "lib\marketplaceIntegration.js" },
  @{ Src = "lib\marketplaceIntegrationRead.js"; Dst = "lib\marketplaceIntegrationRead.js" },
  @{ Src = "lib\marketplaceDispatch.js"; Dst = "lib\marketplaceDispatch.js" },
  @{ Src = "lib\marketplaceSync.js"; Dst = "lib\marketplaceSync.js" },
  @{ Src = "lib\marketplaceWebhookAuth.js"; Dst = "lib\marketplaceWebhookAuth.js" },
  @{ Src = "lib\marketplaceWebhookBody.js"; Dst = "lib\marketplaceWebhookBody.js" },
  @{ Src = "lib\marketplaceWebhooks.js"; Dst = "lib\marketplaceWebhooks.js" },
  @{ Src = "lib\estoqueLedger.js"; Dst = "lib\estoqueLedger.js" },
  @{ Src = "lib\nuvemshopClient.js"; Dst = "lib\nuvemshopClient.js" },
  @{ Src = "lib\nuvemshopOAuth.js"; Dst = "lib\nuvemshopOAuth.js" },
  @{ Src = "lib\nuvemshopOrderStatuses.js"; Dst = "lib\nuvemshopOrderStatuses.js" },
  @{ Src = "lib\trayOrderStatuses.js"; Dst = "lib\trayOrderStatuses.js" },
  @{ Src = "lib\trayConfig.js"; Dst = "lib\trayConfig.js" },
  @{ Src = "lib\trayClient.js"; Dst = "lib\trayClient.js" },
  @{ Src = "lib\trayOAuth.js"; Dst = "lib\trayOAuth.js" },
  @{ Src = "lib\marketplaceStockSync.js"; Dst = "lib\marketplaceStockSync.js" },
  @{ Src = "lib\marketplaceOrderSync.js"; Dst = "lib\marketplaceOrderSync.js" },
  @{ Src = "lib\marketplaceProductMap.js"; Dst = "lib\marketplaceProductMap.js" },
  @{ Src = "lib\marketplaceCategories.js"; Dst = "lib\marketplaceCategories.js" },
  @{ Src = "lib\marketplaceTraySync.js"; Dst = "lib\marketplaceTraySync.js" },
  @{ Src = "lib\marketplaceTrayStockSync.js"; Dst = "lib\marketplaceTrayStockSync.js" },
  @{ Src = "lib\marketplaceTrayWebhooks.js"; Dst = "lib\marketplaceTrayWebhooks.js" },
  @{ Src = "lib\integracaoEventLog.js"; Dst = "lib\integracaoEventLog.js" },
  @{ Src = "lib\oauthState.js"; Dst = "lib\oauthState.js" },
  @{ Src = "lib\productImages.js"; Dst = "lib\productImages.js" },
  @{ Src = "lib\productPrices.js"; Dst = "lib\productPrices.js" },
  @{ Src = "lib\ecommerceBillingClient.js"; Dst = "lib\ecommerceBillingClient.js" },
  @{ Src = "lib\billingAccess.js"; Dst = "lib\billingAccess.js" }
)

New-Item -ItemType Directory -Force -Path (Join-Path $Destino "routes") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Destino "lib") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Destino "middleware") | Out-Null

Copy-Item (Join-Path $DeployPkg "package.json") (Join-Path $Destino "package.json") -Force

foreach ($f in $files) {
  $srcPath = Join-Path $Backend $f.Src
  $dstPath = Join-Path $Destino $f.Dst
  if (-not (Test-Path $srcPath)) {
    Write-Error "Arquivo não encontrado: $srcPath"
    exit 1
  }
  Copy-Item $srcPath $dstPath -Force
  Write-Host "OK $($f.Dst)"
}

Write-Host ""
Write-Host "Copiado para: $Destino"
Write-Host "Monte no index.js do apiconfec: painel, billing e storage do e-commerce."
