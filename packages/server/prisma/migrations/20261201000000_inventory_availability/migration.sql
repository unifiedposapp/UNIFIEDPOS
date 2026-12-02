-- Automatic inventory-availability sync
-- Product: stock-driven sellability flag + tracked opt-in
-- StoreSettings: master switch for the availability engine
-- All additive with safe defaults: existing rows stay visible until the first reconcile.

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "availableForSale" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "trackInventory" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "store_settings" ADD COLUMN     "autoAvailabilitySync" BOOLEAN NOT NULL DEFAULT true;
