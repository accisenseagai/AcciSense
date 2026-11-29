package me.capcom.smsgateway.modules.messages

import me.capcom.smsgateway.modules.messages.vm.MessageDetailsViewModel
import me.capcom.smsgateway.modules.messages.vm.MessagesListViewModel
import org.koin.androidx.viewmodel.dsl.viewModel
import org.koin.core.module.dsl.singleOf
import org.koin.dsl.module

val messagesModule = module {
    singleOf(::MessagesRepository)
    singleOf(::MessagesService)
    singleOf(::MessageStateService)
    viewModel { MessagesListViewModel(get()) }
    viewModel { MessageDetailsViewModel(get()) }
}

val MODULE_NAME = "messages"

/** AcciSense: texts starting with this are calls (see MessagesService.placeCalls). */
const val CALL_PREFIX = "[call]"
const val CALL_RING_MS = 30_000L
const val CALL_GAP_MS = 3_000L
