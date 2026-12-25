-- CreateTable
CREATE TABLE "pickup_requests" (
    "id" TEXT NOT NULL,
    "pickupDate" TEXT NOT NULL,
    "pickupTime" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "packageCount" INTEGER NOT NULL DEFAULT 0,
    "providerPickupId" TEXT,
    "message" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pickup_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pickup_requests_pickupDate_key" ON "pickup_requests"("pickupDate");
