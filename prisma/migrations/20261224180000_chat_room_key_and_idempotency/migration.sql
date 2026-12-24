-- AlterTable
ALTER TABLE "chat_rooms" ADD COLUMN     "key" TEXT;

-- AlterTable
ALTER TABLE "chat_messages" ADD COLUMN     "idempotency_key" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "chat_rooms_app_id_tenant_id_key_key" ON "chat_rooms"("app_id", "tenant_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "chat_messages_room_id_idempotency_key_key" ON "chat_messages"("room_id", "idempotency_key");

