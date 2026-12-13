import { MedusaService } from "@medusajs/framework/utils"
import { MessageThread } from "./models/thread"
import { Message } from "./models/message"

/** CRUD for Admin → Messages. Logic lives in lib/messages/. */
class MbsMessagesModuleService extends MedusaService({
  MessageThread,
  Message,
}) {}

export default MbsMessagesModuleService
