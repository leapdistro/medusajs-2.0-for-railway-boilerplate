import { Module } from "@medusajs/framework/utils"
import MbsMessagesModuleService from "./service"

export const MBS_MESSAGES_MODULE = "mbs_messages"

export default Module(MBS_MESSAGES_MODULE, {
  service: MbsMessagesModuleService,
})
