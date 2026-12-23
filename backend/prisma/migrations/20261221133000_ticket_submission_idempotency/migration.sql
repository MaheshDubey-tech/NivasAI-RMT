ALTER TABLE "Ticket" ADD COLUMN "submissionKey" TEXT;

CREATE UNIQUE INDEX "Ticket_submissionKey_key" ON "Ticket"("submissionKey");
