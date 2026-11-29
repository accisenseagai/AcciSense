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
const val CALL_RING_MS = 45_000L          // ringing + the alert read aloud a few times, then hang up
const val CALL_SPEAK_AFTER_MS = 6_000L     // start speaking once the call has had time to connect
const val CALL_DEFAULT_WORDS = "This is an AcciSense accident alert. Please check your text messages for the location and video."
const val CALL_GAP_MS = 3_000L
