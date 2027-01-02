// The composition root: upstream's API and worker in one Node process (spec 4.2, 11.1).
// Upstream's createApp is used as is; the overrides below are the Sticks wiring.
import { usageByKind, WORK_KINDS, type WorkKind } from "./usage-kinds.js";
import { cycleUsage } from "./cycle-usage.js";
import { authorizeCaller, CallerKeyError, callerOfKey, callerScope, mintCaller, preBindSite, rebindSite, revokeCaller } from "./caller-keys.js";
import { FORGET_EVERY_MS, forgetGoneChats } from "./chat-memory-forget.js";
import { forgetChatRest, REST_EVERY_MS, restMode } from "./chat-rest.js";
import { orgCreditsTransport, orgOfStick, pulsarCall, PulsarLinkError, runCreditsTransport, setTenantPulsar, siteWebOrigin, targetForOrg, tenantEngram, validPulsarUrl } from "./pulsar-link.js";
import { gatewayAnswer } from "./pulsar-answer.js";
import { requesterHeaders } from "./pulsar-signing.js";
import { fileURLToPath } from "node:url";
import { InMemoryRealtimeFanout, resolveDeploymentModel } from "../../../packages/adapters/src/index.ts";
import { createApp, type AppHandles } from "../../api/src/app.js";
import { createDb, deployMigrations, provisionRuntimeRole } from "../../../packages/db/src/index.ts";
import { createServiceLogger, SERVICE_NAMES } from "../../../packages/logging/src/index.ts";
import { databaseUrlWithPassword, readSecret, runtimeDatabaseUrl, SECRETS_DIR } from "./config.js";
import { startBootScheduler } from "./boot-pass.js";
import { SkillCurator } from "./skill-curator.js";
import { sticksTeammateJob } from "../../../packages/adapters/src/tools/fleet-tools.ts";
import { platformSkillHooks, skillUseHooks } from "../../../packages/adapters/src/tools/skill-tools.ts";
import { BUILTIN_AGENT_SKILLS } from "../../../packages/adapters/src/tools/builtin-skills.prompt.ts";
import { affidavitFileName, affidavitPdf, BBBEE_PATH, BBBEE_SKILL, BbbeeError, type BbbeeRules, readFacts, workOut } from "./bbbee.js";
import { PlatformSkills, SkillVersionError } from "./platform-skills.js";
import { helperSandboxFromEnv, placeOf, sendToHelper } from "./helper-computer.js";
import { limitToolServers } from "./tool-server-limits.js";
import { FUNDER_SITES, lockTenderSubmit, portalHosts, portalOf, TenderSubmitLock } from "./tender-submit-lock.js";
import { createRuntimeModels } from "../../../packages/adapters/src/runtime/pi/pi-runtime-models.ts";
import { judgeWebCall, noteShown, ShownThings } from "./web-steps.js";
import { sticksWebSteps } from "../../../packages/adapters/src/runs/tools/web-step-gate.ts";
import type { BrowserProvider } from "../../../packages/adapter-kit/src/index.ts";
import { createBrowserProvider } from "../../../packages/adapters/src/browser/browser-provider-factory.ts";
import { ensurePluginDraftTable } from "./plugin-draft-store.js";
import { GUEST_TABLE_SQL } from "./pulsar-session.js";
import { grantMessageEditsToRuntime, MESSAGE_EDITS_INDEX_SQL, MESSAGE_EDITS_TABLE_SQL } from "./message-edits-table.js";
import { applyStickDefaults, ensureTenantSpace } from "./first-boot.js";
import { BOARD_KNOWLEDGE, type BoardRules, seatKnowledge } from "./board-knowledge.js";
import { boardsPass, meetingCosts } from "./boards.js";
import { lastResults } from "./last-results.js";
import { noteMail, ownTimes, readTimes, saveTimes } from "./own-times.js";
import { answerFromPhone, phoneNotes } from "./phone-notes.js";
import { answerOffer, collectOffers, offerBot, openOffer } from "./instruction-offers.js";
import { answerNoticed, collectNoticed, listNoticed, noticedBot } from "./noticed.js";
import { answerRoutineOffer, askOnConnect, collectRoutineOffers, CONNECTIONS_EVERY_MS, offeredOnOwnClock, openRoutineOffer, routineOfferBot } from "./routine-offers.js";
import { prismaStickNotes } from "./stick-notes.js";
import { repairScrambled } from "./stick-notes-repair.js";
import { ensureMarketWatchRoutines } from "./market-watch.js";
import { syncRhythm } from "./rhythm.js";
import { FIRST_HELLO_EVERY_MS, firstHelloPass, setupStateFrom, type SetupState } from "./first-hello.js";
import { onboardingStateOf, type OnboardingState } from "./onboarding-gate.js";
import { chiefsOnEveryday, everydayModel, putChiefsOnEveryday } from "./chief-model.js";
import { ensureMorningBrief, leadSticks, moveInboxWatches } from "./lead-stick.js";
import { closeGoneAccounts } from "./stick-account-close.js";
import { ensureStickAccounts, syncStickDirectors } from "./stick-account-ensure.js";
import { type BriefWeatherDeps, briefWeatherForRun, sayWeatherTown } from "./brief-weather.js";
import { businessChiefs } from "./business-chiefs.js";
import { companyName, ensureSpaceNames } from "./company-name.js";
import { ensureWeeklyReview } from "./weekly-review.js";
import { WEEKEND_CHOICES, WeekendBrief } from "./weekend-brief.js";
import { OLD_ZONE } from "./given-routines.js";
import { signalsFrom, wakeReliabilityEngineer } from "./reliability-engineer-stick.js";
import { ensureHiringRule, hiringKind } from "./hiring.js";
import { mayEditPlan, NOT_PLAN_EDITOR, PLAN_AREA, PLAN_READ_OPS } from "./plan-editor.js";
import { PLAN_QUESTIONS_PATH, PLAN_SAVE_PATH, planAnswersCall } from "./plan-answers.js";
import { askWords, type Look, wordsForRules } from "./ask-words.js";
import { changedSinceAsked } from "./as-shown.js";
import { AUTOMATION_ACTIONS, AUTOMATIONS_PATH, automationsCall, automationsDeps } from "./automations.js";
import {
  answerLetter, DRAFTS_PATH, handInDraft, LETTER_ACTIONS, LETTER_TASK, readWake, WAKES_PATH, wakeStick, type CardDeps, type WakeDeps,
} from "./wakes.js";
import { isChiefOfStaff, setVatNumber, VAT_NUMBER_PATH } from "./company-vat.js";
import { ensurePersonalizeOffer } from "./personalize.js";
import { secondTryAfterFailure } from "./routine-second-try.js";
import { busyGate, recordSkip, ROUTINE_SKIPS_TABLE_SQL } from "./routine-busy-skip.js";
import { checkOptionsFrom, checkRoutinesIfDue, LOOK_EVERY_MS } from "./routine-doctor.js";
import { assignedOverview, type WorkShareTransport } from "./assigned-credits.js";
import { LimitsError, readLimits, saveLimits } from "./approval-limits.js";
import { type AskerDeps, askerOfRun, peopleInSpace, pulsarNameFor } from "./asker.js";
import { KEEP_PUSH_SQL, keepTicketRun, startedFrom, startRunFrom } from "./run-from.js";
import { type Asked, callerFor, CHECK_EVERY_MS, type CheckDeps, checkSwitch, mailboxPass, NEW_WORK_TOOLS, ownersOf, setCheck } from "./mailbox-check.js";
import {
  answerWaitCard, type App as MailApp, APPS as MAIL_APPS, ASK_ACTIONS, ASK_TASK, type Found, MAIL_LOOK_EVERY_MS, type Papers, type Place, stopFor, TRACKED_NOTE, trackedFor,
  trackingPass, TRACKING_PATH, trackSent, trackTool, type TrackingDeps,
} from "./mail-tracking.js";
import { incoming as gmailIncoming } from "./plugins/gmail.js";
import { AssignError, clearAssignment, clearAssignmentsOf, listAssignments, saveAssignment } from "./assigned-people.js";
import { eraseDueTenants, keepDays, LEAVING_TABLE_SQL, type LeaveHooks, LeaveRefused, LeaveUnknownSite, tenantLeaves } from "./tenant-leave.js";
import { holdsOrgAdminRole, mayActForStick, signedPersonOf, stickRef, threadOfMessage, type StickRef } from "./stick-access.js";
import { OperatorError, operatorAllowed, readOperator, saveOperator, syncBriefAudience } from "./operator.js";
import { AccountDeleteRefused, deleteEngineAccount, leaveEngine, leaverId } from "./account-delete.js";
import { type Tenant, engineUserId, HUB_TENANT, hasSharedTenants, knownTenant, loadTenants, ownsPlatform, pulsarSiteForSession, pulsarSiteForStick, tenantBySite, registerLegacyTenant, registerTenant, TenantConflictError, TenantError } from "./tenants.js";
import { PERSON_GATEWAY_PATH, personGateway } from "./person-gateway.js";
import { ADOPT_EVERY_MS, adoptOurPhoneLines } from "./phone-host.js";
import { isPlatformCaller, PLATFORM_CALLERS_TABLE_SQL, platformCallerOf } from "./platform-callers.js";
import { pullSettings, SettingsError, SettingsStore } from "./settings.js";
import { callHub, mayUseOnboardingToken, OnboardingError, onboardingEnabled, onboardingPluginDocument, readOnboardingToken, saveOnboardingToken, type OnboardingTool } from "./hub-onboarding.js";
import { sqlDraftRepository } from "./plugin-draft-store.js";
import { seedBuiltinPlugin } from "./plugin-seed.js";
import { BUILTIN_PLUGIN } from "./builtin-plugins.js";
import { type GithubDeps, GithubError, githubStatus, installationsForStick, installLink, InstallationTokens, NothingInstalled, outsideJob, runGithubTool, saveInstallation, verifyState, type Fetch as GithubFetch, type GithubAppConfig } from "./github-app.js";
import { lentGithub, platformIsAbove, type Lent as LentGithub } from "./github-lent.js";
import { connectLink, disconnectOwner, ownRepos, githubOwners, ownersLink } from "./github-owners.js";
import { ALL_STICK_TOOL_NAMES, approvedPlugins, CODE_JOB_TOOL_NAMES, hiddenStickTools, PLAN_PLUGINS, StickToolError, stickToolRequest, toolsOf } from "./stick-tools.js";
import { type AttachedFile, helperFromEnv, openAttachedFile } from "./open-file.js";
import { connectionOf, PLUGIN_TOOL_INDEX, PLUGIN_TOOL_NAMES, PluginToolError, pluginLabel, runPluginTool, type GatewayCall } from "./plugin-tools.js";
import { PLUGIN_TOOLS } from "./plugin-tools.generated.js";
import { APP_TOOL_NAMES, appStates, connectedFrom, forgetConnectedApps, pausedAppTools, pausedProviders, readAppStates, unconnectedAppTools } from "./connected-apps.js";
import { CodeJobs, type Repo } from "./code-jobs.js";
import { type PictureDeps, pictureInChat, readChatPicture } from "./chat-picture.js";
import { answerConnectCard, askedHigher, BOOKS_ELSEWHERE_NOTE, BOOKS_HERE_NOTE, booksAreHere, CONNECT_TASK, type ConnectDeps, connectPass, goneWithout, CONNECT_LOOK_MS, missingInBrief, missingNeeds, missingNote, NOBODY_THERE, showConnectCard, SIGN_IN, type States } from "./connect-card.js";
import { GITHUB_PLUGIN_DOCUMENT, GITHUB_PLUGIN_NAME } from "./github-plugin-document.js";
import { type CreditsTransport, acknowledgeCreditsBack, MICROS_PER_CREDIT, type PausedRun, creditsView, topUp, topUpPacks, webCheckout, savedCards, payWithCard, removeCard, recordRenewal, resumeAfterRenewal, settleLeftovers, socketTransport } from "./pulsar-credits.js";
import { storageItems, storageView, type StorageTransport } from "./storage.js";
import { CREDITS_LOOK_PATH, CREDITS_LOOK_TOOL, CreditsLook, stepsOf, type OwnDay } from "./credits-look.js";
import { creditsRunHook } from "./credits-run-hook.js";
import { chatsOfToday, clearLowMarker, payingOrg, summariseEarly, summariseOnceWhenLow } from "./credits-low.js";
import { daySummaryOn, KEEP, LOOK_EVERY_MS as NIGHT_LOOK_MS, type NightResult, NightSummaries, stampIn, summariseThrough } from "./end-of-day.js";
import { sticksAskWords, sticksBeforeAsk } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { sticksCallObservers } from "../../../packages/adapters/src/runs/turn/run-model.ts";
import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { sticksDraftChecks, sticksQuietFollowUps, sticksReplyWords } from "../../../packages/adapters/src/runtime/pi/sticks-draft.ts";
import { sticksWebFiles } from "../../../packages/adapters/src/web/sticks-web-file.ts";
import { sticksThinkingBoosts, sticksTurnSteers } from "../../../packages/adapters/src/runtime/pi/tools/turn-budget.ts";
import { WRAP_UP_RESUME, wrappedUp, wrapUpPercent } from "./credits-wrap-up.js";
import { sticksModelChoosers } from "../../../packages/adapters/src/runs/assembly/run-assembly-capabilities.ts";
import { autoModelChooser, gatewayAsk, parseAutoTiers, workOfRun } from "./model-chooser.js";
import { groupFits, WHATSAPP } from "./phone-answer.js";
import { chatStick } from "./website-chat-stick.js";
import { answerVisitor, chatCall, listPrice, tierFor, type WebsiteChatDeps, WebsiteChatError } from "./website-chat.js";
import { countUncharged, startUncharged, summaryModel } from "./uncharged-calls.js";
import { figuresOf } from "./figure-sources.js";
import { OWNER_TIME_PATH, ownerFreeTime, timeFacts } from "./owner-time.js";
import { businessFigures, FIGURES_PATH, FIGURES_TOOL, type FiguresDeps, figuresForRun } from "./business-figures.js";
import { FIND_PLACES_TOOL, findPlaces, PLACES_PATH, PlacesReady } from "./places.js";
import { BUSINESS_DETAILS_PATH, BusinessDetails, saveBusinessDetails } from "./business-details.js";
import { askLook, BRING_OVER_NOTE, BRING_OVER_PATH, bringOver } from "./bring-over.js";
import { FIRST_NUMBER_PATH, firstNumberNote, firstNumberRefusal, paperOf, setFirstNumber, stillOpen, stillOpenLook } from "./first-number.js";
import { isConversationalRun } from "../../../packages/core/src/runs/run-state.ts";
import { chatStyleNote } from "./chat-style.js";
import { cardWaits, closeOthersOn, type OpenCardDeps, tidyCards } from "./open-cards.js";
import { chiefBriefNote, readsOwnTeam, teammateBrief } from "./teammate-brief.js";
import { afterChange, jobOf, keepPlatformLines, newJob, ownWordsMark } from "./teammate-job.js";
import { NUMBER_GUARD_MARKER, numberGuardPrompt, numbersIn, shouldGuard, uncalculatedNumbers } from "./number-guard.js";
import { PlainAnswer, plainDates } from "./plain-answer.js";
import { isPlatformOwner } from "./new-business-chief.js";
import { CORRECT_TOOL, noMoreCorrections } from "./correction-limit.js";
import { Corrections, CORRECTIONS_PATH, correctionsReport, correctionWords, ensureCorrections, standsOutLine } from "./corrections.js";
import { estimate, hasAllowedJobCard, jobApproval } from "./tool-facts.js";
import { FixTries, fixItReply, HARNESS_EVENTS_TABLE_SQL, safeRecorder, STUCK_TELL, triesLeft, unverifiedReply, validationIn, verifiedIn } from "./harness.js";
import { answerStuckCard, raiseStuckCard, STUCK_CARDS_TABLE_SQL, type StuckCardDeps, type StuckStep } from "./stuck-cards.js";
import { stuckCardStore } from "./stuck-card-store.js";
import { SECOND_LOOK_TOKENS, secondLook, SecondLookHolds, ThinkHarder, thinkingBoost } from "./second-look.js";
import {
  dropExample,
  ensureExampleTables,
  examplesForRun,
  learnedEvalSets,
  learnFromRun,
  prismaExampleReader,
  voteOnExample,
  type ExampleDeps,
} from "./run-examples.js";
import { COUPON_LOOK_BACK, couponNoteForRun } from "./coupon-card.js";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { sticksWaitNotice } from "../../../packages/adapters/src/messaging/bot-messages.ts";
import { storedMessageBlocks } from "../../../packages/db/src/threads/message-blocks.ts";
import { sticksStepLooks } from "../../../packages/adapters/src/runs/tools/run-tools.ts";
import { sticksRunLimits } from "../../../packages/adapters/src/runs/turn/sticks-run-limits.ts";
import { parseProfileLimits, parseProfileRules, profileFor, runLimitsFor, threadProfile } from "./model-profile.js";
import { gatewayHeaders, gatewayUrlFor } from "./gateway.js";
import { claudeStatus, reportOutage, startClaudeProbe } from "./claude-status.js";
import { LOOK_EVERY_MS as VERSION_LOOK_MS, WATCH_EVERY_MS as VERSION_WATCH_MS } from "./model-follow.js";
import { startModelFollower } from "./model-follow-live.js";
import { sticksModelVersions } from "../../../packages/adapters/src/models/sticks-model-versions.ts";
import { blocksText } from "./keep-going-wiring.js";
import { prismaWords, SUGGESTION_TOKENS, suggestPlanAnswers, TooManySuggestions } from "./plan-suggestions.js";
import { InMemoryJobQueue, jobJournals } from "../../../packages/adapters/src/runs/wakeups/in-memory-job-queue.ts";
import { deadJobs, ensureDurableJobsTable, pruneDeadJobs, replayDeadJobs, restoreJobs, sqlJobJournal } from "./durable-jobs.js";
import { daysFrom, recordEngineStart, reliabilityReport } from "./reliability.js";
import { compactHistory, sticksSummaryModels, sticksSummaryNotes } from "../../../packages/adapters/src/runtime/context/history-compaction.ts";
import { createLessonHost, END_OLD_LESSONS_EVERY_MS, endLesson, endOldLessons, ensureLessonSpace, isLessonStudent, lessonHostSpawnKey, lessonStudentUserId, LessonHostError } from "./lesson-host.js";
import { openAsks } from "./asks.js";
import { homeView, waitingRows } from "./home.js";
import { endUnanswerableWaits, UNANSWERABLE_EVERY_MS } from "./unanswerable-waits.js";
import { hostAnswer, LessonHelp, TRY_AGAIN_EVERY_MS } from "./lesson-help.js";
import { LESSON_RUNS_TABLE_SQL, lessonRun, LessonRunError, parseScript, saveLessonRun, scriptForStick } from "./lesson-runs.js";
import { endOnboardingSession, markSessionFinished, prismaChatReader, sessionByStick, startOnboardingSession, sweepFinishedSessions, type OnboardingSummary } from "./onboarding-sessions.js";
import { ensureOnboardingStick, ONBOARDING_SPAWN_KEY, removeOnboardingStick } from "./onboarding-stick.js";
import { askedName, isGuestSession, isHubAdminSession, openPulsarSession, sessionTokenFrom } from "./pulsar-session.js";
import { tzOffsetFromEnv } from "./tz-offset.js";
import { checkBuilderKey, providerKeysInEnv } from "./gateway.js";
import { noteAccessor } from "./access-log.js";
import { LessonsPass } from "./lessons-pass.js";
import { bearerMatches, engineSecretFrom, IdleTracker, pushIdle, readIdleInputs } from "./idle.js";
import { closeStreamsOf, liveScripts, openStreams } from "./activity.js";
import { PRIVATE_HOURS, PRIVATE_LOOK_MS, PrivateChatRefused, PrivateChats } from "./private-stick.js";
import { foundAnswer, gotAnswer } from "./record-answers.js";
import { DOCUMENTS_AREA, documentAnswer, findPage, PULSAR_GATED_AREAS, pluginName, pulsarRequest, PulsarProxyError, withDocument } from "./pulsar-plugins.js";
import { EMAIL_OPS, EMAIL_PLUGIN_NAME, emailGatewayRequest, EmailProxyError, GATEWAY_PATH, loadAttachments, openedEmailFile, seedEmailPlugin } from "./email-plugin.js";
import { seedTendersPlugin, TENDERS_PLUGIN_NAME, tendersGatewayRequest, TendersProxyError } from "./tenders-plugin.js";
import { suggestEquity, withdrawClosedEquity, type EquityAnswer } from "./equity-asks.js";
import { answerTenderAsk, giveBriefings, lookForPerson, openEarlierProjects, planAccepted, raiseTenderAsks, readBriefings, settleTenderAsks, TENDER_ASK_EVERY_MS, type Lead, type TenderAskDeps, withdrawUnfitAsks } from "./tender-asks.js";
import { answerJobSiteAsk, JOB_SITE_TASK, jobSitesFor, jobSitesRefused, type JobSiteDeps } from "./job-sites.js";
import {
  ACCESS_ACTIONS, ACCESS_EVERY_MS, ACCESS_TASK, accessApprovalOn, accessPass, allowAtHire, answerAccessCard, inPlan, itemsOf, jobAccess, mayOpen,
  maySee, ownerName, readAccess, startAccessApproval, waitsForOwner, type AccessDeps,
} from "./record-access.js";
import { NEW_BUSINESS_NEWS_EVERY_MS, newBusinessNewsPass, seniorChiefOfOwner } from "./new-business-news.js";
import {
  ANSWER_CHIEF_PATH, ANSWER_CHIEF_TOOL, ANSWER_SENIOR_PATH, ANSWER_SENIOR_TOOL, answerChief, answerSenior, ASK_CHIEF_PATH, ASK_CHIEF_TOOL, askChiefOf, CHIEF_ASK_PATH, CHIEF_HEARD_PATH, type ChiefTalkDeps,
  hasSenior, readChiefAsk, readChiefHeard, seniorOf, tellSenior, wakeChief,
} from "./chief-talk.js";
import { TeamNotes } from "./team-note.js";
import { askChief, BUSINESS_JOB_PATH, businessJob, LIMITED_JOB_PATH, mayBrief, readJob, ROOM_JOB_PATH } from "./room-jobs.js";
import { RoomJobCredits } from "./room-job-credits.js";
import {
  askStick, handInAnswer, readNote, readQuestion, ROOM_ANSWER_PATH, ROOM_NOTE_PATH, ROOM_QUESTION_PATH, tellOwner, type HandInReply, type RoomDeps,
} from "./rooms.js";
import {
  askForBriefing, BRIEFING_ASK_PATH, BRIEFING_WHEN_PATH, type BriefingDeps, ChiefReports, isSeniorChief, readBriefingAsk, readBriefingWhen,
  whenBriefed, WEEKLY_BRIEF_PATH, weeklyBrief,
} from "./weekly-briefing.js";
import { answerRefundAsk, raiseRefundAsks, refundApprovalProof, REFUND_ACTIONS, REFUND_ASK_EVERY_MS, REFUND_TASK, type HubRefund, type RefundAskDeps } from "./refund-asks.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { CLAUDE_CODE_TOOL, CLAUDE_CODE_TOOL_PATH, ClaudeTeam, claudeTeamOn, PASS_EVERY_MS as CLAUDE_TEAM_EVERY_MS } from "./claude-team.js";
import { hubTeamSpace, hubTeamSpaceFor } from "./hub-team.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { tenderReader } from "./tender-files.js";
import { staysLocked } from "./tender-open.js";
import { packStore } from "./tender-pack.js";
import { remindOfTenders } from "./tender-reminders.js";
import { wordsOfPerson } from "./tender-said.js";
import { tenderTools } from "./tender-tools.js";
import { ARCHIVE_PROJECT_PATH, ARCHIVE_PROJECT_TOOL, clearProjects, type ClearingDeps, DELETE_PROJECT_PATH, DELETE_PROJECT_TOOL, lookAtProjects } from "./project-clearing.js";
import { lookAtSale, RECORD_SALE_PATH, RECORD_SALE_TOOL, recordSale, type RecordSaleDeps, saleGuard } from "./record-sale.js";
import { aboutProducts, lookAtProducts, productsGuard, SAVE_PRODUCTS_PATH, SAVE_PRODUCTS_TOOL, saveProducts, type SaveProductsDeps } from "./save-products.js";
import { lookAtPaper, paperGuard, SEND_PAPER_PATH, SEND_PAPER_TOOL, sendPaper, type SendPaperDeps, writtenOut } from "./send-paper.js";
import { answerProjectOffer, PROJECT_OFFERS_EVERY_MS, raiseProjectOffers, type ProjectOfferDeps } from "./project-offers.js";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { answerRunInput, askAnswerHooks, pressOnlyCards } from "../../../packages/db/src/threads/thread-ask.ts";
import { answerRelayed, hasCopies, isRelayed, RELAY_EVERY_MS, relayNote, type RelayDeps, relayPass, standsWith } from "./relayed-asks.js";
import { forwardVoice, voiceProxyToken } from "./voice-proxy.js";
import { readGatewayKey } from "./gateway.js";
import { addReaction, listReactions, ReactionError } from "./reactions.js";
import { answerWaiting, waitingCards } from "./waiting.js";
import { handoff, markWrong, WrongMarkError } from "./wrong-marks.js";
import { calculate, CalcError, calculatorPluginDocument } from "./calculator.js";
import { ensureStickGenders } from "./stick-genders.js";
import { nameNewStick } from "./hire-names.js";
import { NAMES_TOKENS, namesKeeper } from "./names-stick.js";
import { renameSecondEthan } from "./two-ethans.js";
import { ensureV2Looks, jobMoved, seenV2Change, stickLooks } from "./stick-v2.js";
import { ensureRoleTraining, trainEarlierOn } from "./stick-training.js";
import { LOCALE_TABLE_SQL, readLocale, UNKNOWN_LOCALE } from "./company-locale.js";
import { answerOf, feedbackSummary, rateReply, ReplyFeedbackError } from "./reply-feedback.js";
import { chargedAsk, mostMicros } from "./charged-ask.js";
import { isSupportRun, StickHelp, stickOfSupport } from "./stick-help.js";
import { ANSWER_TOKENS, HELP_KINDS, type HelpKind, MOST_PROMPT } from "./stick-help-words.js";
import {
  addLine, ANSWERS, answerJob, type Answer, eraseOldChats, feedbackBoard, type JobAsk, JobFeedbackError, mayAsk, openChat, type ReadPage, staffSwitch, takeBack,
} from "./job-feedback.js";
import { saveStickToken, stickToken, STICK_TOKENS_TABLE_SQL, validStickId } from "./stick-pulsar-accounts.js";
import { fetchForSite, useSiteOrigins } from "./pulsar-site-fetch.js";
import { DrainState, SiteDrainState, drainFlag, drainingOrgs, sessionOrg } from "./drain.js";
import { DONE_DETAIL, DONE_TASK, doneWords, elsewhereWords, ensureSignInTables, heldRefused, HeldSignIns, MAY_ANSWER, SWEEP_MS } from "./held-sign-ins.js";
import { OwnerComputer, OwnerComputerError, ownerComputerPluginDocument } from "./owner-computer.js";
import { applyDutyChange, defaultCompanyHours, DutyError, dutyPluginDocument, dutyState, DutyStore, parseHours, withinHours } from "./duty.js";
import { OvertimeStore, overtimeAfterRun } from "./overtime.js";
import { newBotHooks } from "../../../packages/adapters/src/bots/new-bot-names.ts";
import { ticketMovedHooks } from "../../../packages/adapters/src/tasks/ticket-changes.ts";
import { ticketWakeHooks } from "../../../packages/adapters/src/tasks/ticket-wake.ts";
import { routineGates, routineHolds } from "../../../packages/adapters/src/runs/assembly/run-routines.ts";
import { type RunFinishedEvent, runFinishedHooks } from "../../../packages/db/src/threads/events.ts";
import { sticksRoutineReads } from "../../../packages/db/src/threads/messages.ts";
import { runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { cancelPausedSpaceRuns, setSpacePaused } from "../../../packages/db/src/spaces/space-pause.ts";
import { watchToolProviders } from "../../../packages/adapters/src/routines/routine-watch.ts";
import { routineRetryJob, routineWakeupJob, runContinueJob } from "../../../packages/adapter-kit/src/index.ts";
import { HELPER_LOOK_EVERY_MS, HelperWait } from "./helper-wait.js";
import { DEFAULT_POLICY, KeepGoingStore } from "./keep-going.js";
import { clockOf, DayLimit, ensureDayStops, LIMIT_TASK, limitBlocks, spentSince } from "./day-limit.js";
import { completeGoal, GoalError, GOALS_TABLE_SQL, goalPluginDocument, keepGoingAfterRun, queueFollowUpDurable, readGoal, setGoal, type FollowUpDeps, type RunFinished, type SnapshotReader } from "./keep-going-wiring.js";
import { draftTaughtSkill, ensureTeachTables, lessonPrompt, MAX_LESSON_BYTES, mintTeachLink, ownerOfTeachToken, readLesson, saveLesson, TeachError } from "./teach-link.js";
import { FEATURES_TABLE_SQL, NOT_IN_PLAN, planRefusal, pluginAllowed, readSitePlan, saveSitePlan } from "./features.js";
import { CATALOG_TABLE_SQL, readCatalog, saveCatalog } from "./app-catalog.js";
import { CheckedBeforeDone, checkBeforeDoneOn } from "./checked-before-done.js";
import { allowedGoOn, allowedNotDone, allowedPrompt, answerAndGoOn, createRecordRequest, getRecordRequest, listRecordRequests, RECORD_CARD_TELL, RECORD_REQUESTS_STICK_SQL, RECORD_REQUESTS_TABLE_SQL, recordConfirmPluginDocument, RecordRequestError } from "./record-requests.js";

const DB_PACKAGE_DIR = fileURLToPath(new URL("../../../packages/db", import.meta.url));

export type EngineStartOptions = {
  /** Environment to read settings from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Folder holding db_password and content_key. Defaults to /run/secrets. */
  secretsDir?: string;
  /** Extra createApp overrides (tests use these for the sandbox, runtime and sign-up). */
  overrides?: Record<string, unknown>;
};

/**
 * Starts the engine: reads the two secrets, runs upstream's migrations as the tenant's login, then
 * calls createApp with the Sticks settings. Returns upstream's handles; stop() closes everything.
 *
 * Roles stay with the platform: this boot runs only the schema migrations, as the tenant's login.
 * The in-memory job driver needs no queue schema, so the queue step is skipped too.
 */
/** A statement that returns no rows: table and index setup. */
export const SCHEMA_STATEMENT = /^\s*(CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE)\b/i;

/** Upstream's handles, plus `sql`: the engine's own SQL on the owner login (setup tables and platform reads). */
export type EngineHandles = AppHandles & {
  sql: (text: string, values?: unknown[]) => Promise<unknown[]>;
  /** Reads what a pupil of a live lesson just wrote to its host (lesson-help.ts). */
  pupilSaid: (userId: string, text: string) => Promise<void>;
  /** One look of the night at which chats are to be summarised (end-of-day.ts). Unset when that is switched off. */
  nightLook?: (now?: Date) => Promise<NightResult>;
};

export async function startEngine(options: EngineStartOptions = {}): Promise<EngineHandles> {
  const env = options.env ?? process.env;
  // STICKS_SECRETS_DIR lets a measurement run point at a temp folder; the product uses /run/secrets.
  const dir = options.secretsDir ?? env.STICKS_SECRETS_DIR ?? SECRETS_DIR;
  const base = env.STICKS_DATABASE_URL?.trim();
  if (!base) throw new Error("STICKS_DATABASE_URL is required");
  // Provider keys reach the engine only through the gateway (brief task 13): refuse to start if one is set.
  const providerKeys = providerKeysInEnv(env);
  if (providerKeys.length > 0) {
    throw new Error(`provider keys must not be in the engine's environment: ${providerKeys.join(", ")}`);
  }
  checkBuilderKey(env, (name) => {
    try {
      return readSecret(name, dir) !== "";
    } catch {
      return false;
    }
  });

  const databaseUrl = databaseUrlWithPassword(base, readSecret("db_password", dir));
  const contentKey = readSecret("content_key", dir);

  // Upstream's content keys and secret store read ENCRYPTION_KEY from the process environment.
  // It is set in memory here, never written to the volume or the database.
  process.env.ENCRYPTION_KEY = contentKey;
  // loadEnv requires DATABASE_URL to be present. The real URL (with the password) is passed as an
  // override below, so the password itself never enters the environment.
  process.env.DATABASE_URL = base;
  // Idle pool clients close after 30 s, so a quiet tenant holds fewer connections (spec 4.3).
  // Read by the 0001 patch in apps/api/src/app.ts.
  process.env.DB_POOL_IDLE_MS = "30000";

  await deployMigrations({ migrationUrl: databaseUrl, dbPackageDir: DB_PACKAGE_DIR });

  const logger = createServiceLogger({ service: SERVICE_NAMES.api });
  // Stability check 2026-12-13: the engine ran on the owner login, a superuser that skips row-level security.
  // Upstream's API now runs on its own runtime login (member of rakazo_app: no superuser, obeys the policies),
  // provisioned here by the owner after migrations. The owner login stays only for the engine's own setup SQL
  // (ownerSql below: CREATE TABLE IF NOT EXISTS, ALTER TABLE ... ADD COLUMN), which a runtime login may not run.
  const runtimeUrl = runtimeDatabaseUrl(databaseUrl);
  const provisioned = await provisionRuntimeRole(databaseUrl, runtimeUrl);
  if (provisioned.warning) throw new Error(`engine runtime login: ${provisioned.warning}`);
  const owner = createDb(databaseUrl, { poolMax: 3, idleTimeoutMillis: 30000, applicationName: "sticks-engine-setup" });
  // Schema statements go through $executeRawUnsafe: through $queryRawUnsafe Prisma's pg adapter read the missing
  // result columns of an ALTER TABLE and threw "Cannot read properties of undefined (reading 'map')", which failed
  // the credits boot settle and every boards pass (stability check 2026-12-13).
  const ownerSql = async <T = unknown[]>(text: string, values: unknown[] = []): Promise<T> =>
    SCHEMA_STATEMENT.test(text)
      ? ((await owner.prisma.$executeRawUnsafe(text, ...values), []) as T)
      : owner.prisma.$queryRawUnsafe<T>(text, ...values);
  // Set once Pulsar is linked (the plugin tools block below); the hidden-tools route uses it.
  let appGateway: ((stick: string, requestedBy: string | undefined) => Promise<GatewayCall | undefined>) | undefined;
  /** The GitHub repositories this person's other businesses lend the Stick's business, by the name Pulsar knows them by. */
  const lentFor = async (stick: string, name: string | undefined): Promise<LentGithub[]> =>
    name ? lentGithub(sql, stick, await appGateway?.(stick, name).catch(() => undefined)) : [];
  const sandbox = helperSandboxFromEnv(env);
  // Local tool servers would run outside every Stick's allowed websites: kept off while the lists are on (queue item 84).
  limitToolServers(env);
  const tenderLock = new TenderSubmitLock();
  // A press in a web page waits for the person's yes, in every approval mode (web-steps.ts, patch 0137).
  const shown = new ShownThings();
  sticksWebSteps.judge = (call) => judgeWebCall(call, shown, portalHosts(env));
  const { browser: ownBrowser, ...overrides } = options.overrides ?? {};
  const realtime = new InMemoryRealtimeFanout();
  // Jobs survive a restart (durable-jobs.ts, patch 0081): the in-memory queue keeps a copy of each in sticks_jobs.
  await ensureDurableJobsTable(ownerSql);
  const journal = sqlJobJournal((text, values) => ownerSql<unknown[]>(text, values));
  if (!jobJournals.includes(journal)) jobJournals.push(journal);
  const handles = await createApp({
    databaseUrl: runtimeUrl,
    encryptionKey: contentKey,
    // Events go to this process only: no Postgres LISTEN connection (spec 4.3, 11.1).
    realtime,
    // The memory job driver is the supported single-process mode (spec 11.1).
    wakeupDriver: "memory",
    // The ticket board moved behind Labs upstream (v0.12); Sticks keeps it on for every account.
    deploymentLabs: ["board"],
    logger,
    // Commands and files for computers go to the sandbox helper when STICKS_COMPUTER=helper (brief task 16).
    sandbox,
    // The page browser, with a tender portal's final Submit locked until the owner approves (tender-submit-lock.ts).
    browser: lockTenderSubmit(noteShown((ownBrowser as BrowserProvider | undefined) ?? createBrowserProvider(undefined, { sandbox }), shown), tenderLock),
    ...overrides,
  });

  // What the last process left queued goes back on the queue, as it was (durable-jobs.ts); each start is counted
  // for the reliability report (reliability.ts).
  const queue = handles.jobs instanceof InMemoryJobQueue ? handles.jobs : undefined;
  const restoredJobs = queue ? await restoreJobs(ownerSql, queue) : 0;
  console.log(JSON.stringify({ msg: "jobs restored", count: restoredJobs }));
  await recordEngineStart(ownerSql, restoredJobs);
  const pruneJobs = () => void pruneDeadJobs(ownerSql).catch((error) => logger.error("dead job prune failed", error));
  pruneJobs();
  const pruneJobsTimer = setInterval(pruneJobs, 60 * 60_000);
  pruneJobsTimer.unref();
  // Once a day, every routine that is on is checked for being broken or late (routine-doctor.ts, queue item 89); the
  // reliability report shows what was found. The first look waits a little, so routines a deploy held can catch up.
  const routineCheckOptions = checkOptionsFrom(env);
  const routineCheck = () =>
    void checkRoutinesIfDue(ownerSql, new Date(), routineCheckOptions)
      .then((check) => {
        if (check) console.log(JSON.stringify({ msg: "routines checked", routines: check.routines, problems: check.problems.length }));
      })
      .catch((error) => logger.error("routine check failed", error));
  const routineCheckFirst = setTimeout(routineCheck, 10 * 60_000);
  routineCheckFirst.unref();
  const routineCheckTimer = setInterval(routineCheck, LOOK_EVERY_MS);
  routineCheckTimer.unref();

  // The engine's own plugin draft table (brief task 21): created if missing, on every start.
  await ensurePluginDraftTable(ownerSql);
  // The built-in GitHub plugin (brief task 22): stored as approved if missing; never overwrites a stored one.
  await seedBuiltinPlugin(sqlDraftRepository(ownerSql), GITHUB_PLUGIN_NAME, GITHUB_PLUGIN_DOCUMENT);
  // Guest sign-ins are recorded here (brief task 9): the front door lets them only read.
  await ownerSql(GUEST_TABLE_SQL);
  // Platform administrators, whose own Pulsar calls go to the platform address (platform-callers.ts).
  await ownerSql(PLATFORM_CALLERS_TABLE_SQL);
  // Corrected replies keep an audit row here (the runtime login cannot create it): see message-edits-table.ts.
  await ownerSql(MESSAGE_EDITS_TABLE_SQL);
  await ownerSql(MESSAGE_EDITS_INDEX_SQL);
  await grantMessageEditsToRuntime(ownerSql);

  // First boot (brief task 10): the tenant's one organization and space, named after the company, and the
  // default block in every active Stick. The block is re-applied every 15 minutes, so a new Stick or one
  // whose block was edited away gets it back (scripts/apply_stick_defaults.py ran nightly before).
  const sql = (text: string, values: unknown[] = []) => ownerSql<unknown[]>(text, values);
  // A family named in STICKS_AUTO_MODELS or STICKS_BACKUP_MODELS runs on its newest tested version (model-follow.ts, patch
  // 0141). Before anything reads those settings. Without such an entry nothing is looked at.
  delete sticksModelVersions.current;
  const versionsGateway = env.STICKS_GATEWAY_URL?.trim();
  if (versionsGateway) {
    const versionStore = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} });
    const versionSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks model versions", fn);
    const follower = await startModelFollower({
      query: sql,
      env,
      baseFor: (p) => gatewayUrlFor(versionsGateway, p),
      headersFor: (p) => gatewayHeaders(p, readGatewayKey(dir, env)),
      postNote: (lead, text) => versionSys(() => versionStore.postNote(lead, text)),
      postAsk: (lead, text, detail, card) => versionSys(() => versionStore.postAsk(lead, text, detail, undefined, card)),
      closeAsk: (a) => versionSys(() => versionStore.closeAsk(a)),
      withdrawAsk: (a) => versionSys(() => versionStore.withdrawAsk(a)),
      answered: countUncharged(sql, "version_test"),
      log: (msg, fields) => logger.info(msg, fields as never),
    });
    if (follower) {
      askAnswerHooks.push((input) => follower.answer(input));
      // STICKS_MODEL_LOOK=off: every family stays on the version it runs now.
      const looks = env.STICKS_MODEL_LOOK?.trim().toLowerCase() !== "off";
      const lookAtVersions = once(() => (drainFlag.draining ? Promise.resolve() : follower.look()));
      const watchVersions = once(() => (drainFlag.draining ? Promise.resolve() : follower.watch()));
      // A turn that failed may be a new version's doing: looked into now, not in five minutes.
      runFinishedHooks.push((e) => (e.outcome === "failed" ? watchVersions() : undefined));
      if (looks) {
        setTimeout(() => void lookAtVersions(), 60_000).unref();
        setInterval(() => void lookAtVersions(), VERSION_LOOK_MS).unref();
      }
      setInterval(() => void watchVersions(), VERSION_WATCH_MS).unref();
    }
  }
  // Stick job VMs (sandbox/microvm.ts): each job carries its tenant's site and plan tier, so the VM queue holds each
  // tenant to 2 jobs at once, or 10 on Team/Ultra (Ray 2026-12-07). Team/Ultra = the plan that turns on operator or
  // assigning Sticks to people (features.ts); no plan name reaches the engine.
  // Each job also carries the websites its Stick may reach (job-sites.ts, queue item 66); a refused site is logged and
  // becomes an Allow/Deny card in the Stick's chat. STICKS_JOB_SITES=any keeps the old reach (any public site).
  if (sandbox) {
    const anySite = (env.STICKS_JOB_SITES ?? "").trim().toLowerCase() === "any";
    const siteSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks job sites", fn);
    const siteStore = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
    const siteDeps: JobSiteDeps = {
      query: sql,
      stick: async (botId) =>
        ((await sql(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [botId])) as Lead[])[0],
      postAsk: (lead, text, detail, actions) => siteSys(() => siteStore.postAsk(lead, text, detail, undefined, { actions, task: JOB_SITE_TASK })),
      postNote: (lead, text) => siteSys(() => siteStore.postNote(lead, text)),
      closeAsk: (a) => siteSys(() => siteStore.closeAsk(a)),
    };
    sandbox.jobInfo = async (stickId) => {
      const site = await pulsarSiteForStick(sql, stickId);
      const { features } = await readSitePlan(sql, site ?? "");
      return {
        tenant: site ?? `stick:${stickId}`,
        plan: features.operator || features.assign_people ? "team" : "standard",
        ...(anySite ? {} : { allowSites: await jobSitesFor(siteDeps, stickId) }),
      };
    };
    sandbox.onRefusedSites = (stickId, sites) =>
      jobSitesRefused(siteDeps, stickId, sites).catch((error) => logger.error("job site asks failed", error));
    askAnswerHooks.push((input) => answerJobSiteAsk(siteDeps, input));
  }
  // The Stick and organization behind a Stick id or a thread id (stick-access.ts).
  const botOf = (stick: unknown, thread: unknown) => stickRef(sql, stick, thread);
  // Whether the signed-in person may act for a thread's Stick. An unknown thread is refused.
  const mayActOnThread = async (c: { req: { raw: Request } }, threadId: string) => {
    const bot = await botOf(undefined, threadId);
    return bot !== undefined && (await mayActForStick(sql, sessionTokenFrom(c.req.raw.headers), bot));
  };
  const company = env.STICKS_COMPANY_NAME?.trim();
  await loadTenants(sql);
  if (company) {
    const first = await ensureTenantSpace(sql, company);
    // The one-tenant setup becomes the first entry of the tenant list (tenants.ts), keeping its plain user ids.
    const tenant = env.STICKS_TENANT?.trim();
    const site = env.STICKS_TENANT_SITE?.trim();
    let key: string | undefined;
    try {
      key = readSecret("pulsar_public_key", dir);
    } catch {
      key = undefined;
    }
    if (tenant && site && key) await registerLegacyTenant(sql, tenant, site, first.orgId, first.spaceId, key);
  }
  const applyDefaults = () =>
    applyStickDefaults(sql).catch((error) => logger.error("stick defaults failed", error));
  await applyDefaults();
  const defaultsTimer = setInterval(() => void applyDefaults(), 15 * 60_000);
  defaultsTimer.unref();

  // Recover what a restart lost, before anything serves (spec 7.6, brief task 7). The one timer for
  // the nearest due item is held by the scheduler; stop() clears it before upstream shuts down.
  const offset = tzOffsetFromEnv(env);
  // The Pulsar unix socket (credits, Engram) and the per-tenant engine secret.
  const pulsarSocket = env.STICKS_PULSAR_SOCKET?.trim();
  const creditsSecret = engineSecretFrom(dir);
  // The shared engine docker (one per server, STICKS_SHARED_ENGINE=1) has no socket: each tenant's Pulsar is
  // reached on the network (pulsar-link.ts). Runs are metered when there is a socket or the engine is shared.
  const sharedEngine = env.STICKS_SHARED_ENGINE?.trim() === "1";
  const meterRuns = Boolean(creditsSecret && (pulsarSocket || sharedEngine));
  const runTransport = () => runCreditsTransport(sql, creditsSecret!, pulsarSocket);
  // Pulsar /api calls (plugins, Stick accounts, lessons) for a site go to that tenant's own docker.
  if (sharedEngine) {
    const webPort = Number(env.STICKS_PULSAR_WEB_PORT ?? 8000) || 8000;
    useSiteOrigins((site) => siteWebOrigin(sql, site, webPort));
  }
  const deploymentModel = resolveDeploymentModel(env);
  // A chat's summary (end-of-day.ts, credits-low.ts): upstream's compactHistory with the engine's own model and memory.
  const compactChat = (threadId: string, through?: number) =>
    compactHistory(
      {
        prisma: handles.prisma,
        runtime: handles.runtime,
        jobs: handles.jobs,
        memoryProviders: handles.memoryProviders,
        deploymentModelKey: deploymentModel.key,
        deploymentModelConfigured: deploymentModel.configured,
        ...(handles.executor.resolveModel ? { resolveModel: handles.executor.resolveModel } : {}),
      },
      threadId,
      undefined,
      through,
    );
  const readChat = (threadId: string) =>
    handles.prisma.thread.findUniqueOrThrow({
      where: { id: threadId },
      select: { nextMessageSeq: true, historyCompactedUpToSeq: true, historyCompactionSummary: true },
    });
  // Where a summary is written away as well: the business's own Pulsar.
  const engram = meterRuns
    ? tenantEngram(sql, creditsSecret!, pulsarSocket ? { socketPath: pulsarSocket, tenant: env.STICKS_TENANT?.trim() ?? "" } : undefined)
    : undefined;
  // Hold queued work and routines while the whole engine drains before an update (Hermes-style "wait until idle").
  routineHolds.push(() => drainFlag.draining);
  // Backup mode (claude-status.ts): while all of Anthropic is down, routines wait too (held, not skipped).
  routineHolds.push(() => claudeStatus.down);
  {
    const probeGateway = env.STICKS_GATEWAY_URL?.trim();
    if (probeGateway && (env.STICKS_BACKUP_MODELS ?? "").includes("groq/")) {
      const stopProbe = startClaudeProbe(probeGateway, () => readGatewayKey(dir, env), (down) => {
        logger.info(down ? "Anthropic down: backup mode on" : "Anthropic back: backup mode off");
        void reportOutage(env.STICKS_HUB_URL, down, env.STICKS_HUB_SITE?.trim() || "engine");
        if (!down) void scheduler.kick(); // start the routines that waited
      });
      void stopProbe;
    }
  }
  const scheduler = startBootScheduler({
    prisma: handles.prisma,
    jobs: handles.jobs,
    held: () => drainFlag.draining,
    asSystem: (fn) => runAsSystem("sticks boot pass", fn),
    onError: (error) => logger.error("boot scheduler error (boot pass)", error),
  });
  await scheduler.ready;

  // The lead Stick's morning brief (owner's ruling of 27 Nov; lead-stick.ts): added once, re-checked with the
  // defaults pass so a tenant's first Stick gets it soon after it is made.
  /** Regular work goes by the clock of the Stick's own business (day-limit.ts). */
  await ensureDayStops(sql);
  const clock = (stickId: string) => clockOf(sql, stickId, env);
  // Each Stick starts the day from a summary of its chat, and the person keeps the whole chat (end-of-day.ts, patch 0142).
  sticksSummaryNotes[0] = async ({ botId }) => ({ keep: KEEP, stamp: stampIn(await clock(botId)) });
  let nightLook: EngineHandles["nightLook"];
  if (daySummaryOn(env)) {
    // A routine is never given the summary, so the morning brief goes on reading the chat's latest messages themselves.
    sticksRoutineReads.pastSummary = true;
    for (const ddl of [LESSON_RUNS_TABLE_SQL, STUCK_CARDS_TABLE_SQL]) await sql(ddl);
    const nights = new NightSummaries({
      query: sql,
      clock,
      summarise: (chatId, through) => summariseThrough(compactChat, readChat, chatId, through),
      ...(engram ? { remember: engram.remember } : {}),
      stop: () => drainFlag.draining || claudeStatus.down,
    });
    nightLook = (now) => runAsSystem("the night's chat summaries", () => nights.look(now));
    const look = () =>
      nightLook!()
        .then((r) => {
          if (r.summarised || r.held) logger.info("the night's chat summaries", { summarised: r.summarised, held: r.held } as never);
          if (r.failed.length) logger.warn("the night's chat summaries: some failed", { failed: r.failed } as never);
        })
        .catch((error) => logger.error("the night's chat summaries failed", error));
    setTimeout(() => void look(), 5 * 60_000).unref();
    setInterval(() => void look(), NIGHT_LOOK_MS).unref();
  }
  /** Looks in a moment whether a card's copies still fit (relayed-asks.ts); set below, where there are copies. */
  let relaySoon: () => void = () => undefined;
  const wakeRoutine = (id: string, at: Date) => handles.jobs.enqueue(routineWakeupJob(id, at));
  // Whose apps a Stick may open (asker.ts, agent queue item 393): Pulsar is told who asked, by the name it knows them by.
  const nameFor = (stick: string, userId: string) => pulsarNameFor(sql, stick, userId);
  const platformOwners = async (stick: string, userId: string) => isPlatformOwner((await nameFor(stick, userId)) ?? "", env) || (await isPlatformCaller(sql, userId));
  const asking = <T>(fn: () => Promise<T>) => runAsSystem("sticks who asked", fn);
  const askerDeps: AskerDeps = {
    run: (id) =>
      asking(() =>
        handles.prisma.run.findUnique({
          where: { id },
          select: { id: true, botId: true, spaceId: true, userId: true, trigger: true, sourceMessageId: true, delegatedFromRunId: true, routineId: true },
        }),
      ),
    senderRunOf: async (messageId) => {
      const woke = await asking(() => handles.prisma.message.findUnique({ where: { id: messageId }, select: { blocks: true } }));
      const sent = (Array.isArray(woke?.blocks) ? woke.blocks : []).map((b) => (b as { returnToMessageId?: unknown } | null)?.returnToMessageId).find((id) => typeof id === "string");
      if (typeof sent !== "string") return undefined;
      return (await asking(() => handles.prisma.message.findUnique({ where: { id: sent }, select: { runId: true } })))?.runId ?? undefined;
    },
    peopleIn: (spaceId) => peopleInSpace(sql, spaceId),
    startedFrom: (id) => startedFrom(sql, id),
  };
  // Which run a board ticket or a push to carry on came from (run-from.ts, agent queue item 862).
  await startRunFrom(sql);
  ticketWakeHooks.push((woke) => keepTicketRun(sql, woke.runId, woke.writtenByRunId).catch((error) => logger.error("who wrote a ticket was not kept", error)));
  // A finished job that is opened again does not count for the Stick's v2 look (stick-v2.ts).
  ticketMovedHooks.push((move) => jobMoved(sql, move).catch((error) => logger.error("a job sent back was not kept", error)));
  // A Stick that another Stick makes gets a name of its own, and is a man or a woman (hire-names.ts).
  newBotHooks.push((bot) => nameNewStick(sql, bot));
  // The Names Stick (names-stick.ts): the cheapest Auto model, on the platform's own key.
  const namesTier = parseAutoTiers(env.STICKS_AUTO_MODELS ?? "")[0];
  const namesGateway = env.STICKS_GATEWAY_URL?.trim();
  const keepNames =
    namesTier && namesGateway
      ? namesKeeper(
          sql,
          (prompt) =>
            gatewayAsk({
              baseFor: (p) => gatewayUrlFor(namesGateway, p),
              headersFor: (p) => gatewayHeaders(p, readGatewayKey(dir, env)),
              maxTokens: NAMES_TOKENS,
              answered: countUncharged(sql, "names"),
              timeoutMs: 30_000,
            })(namesTier, prompt),
          (msg, f) => logger.info(msg, f as never),
        )
      : undefined;
  /** Who a call is made for: their Pulsar name, and which tools it covers. Undefined: nobody, so no person's apps open. */
  type For = { userId: string; name: string; covers: (tool: string) => boolean };
  const madeFor = async (stick: string, asked: Asked | undefined): Promise<For | undefined> => {
    const caller = await callerFor(sql, stick, asked);
    const name = caller && (await nameFor(stick, caller.userId));
    return caller && name ? { userId: caller.userId, name, covers: caller.covers } : undefined;
  };
  const askerFor = async (stick: string, runId: unknown, someoneElse: boolean): Promise<For | undefined> =>
    typeof runId === "string" && runId ? madeFor(stick, await askerOfRun(askerDeps, stick, runId, someoneElse)) : undefined;
  // New Sticks open no business records until the owner says yes (record-access.ts, queue item 332).
  const accessApproval = accessApprovalOn(env);
  if (accessApproval) await startAccessApproval(sql);
  // One at a time: two calls for the same Stick would each make a token, and only Pulsar's last one works.
  const ensureAccounts = once(async () => {
    const secret = engineSecretFrom(dir);
    if (!secret) return;
    await ensureStickAccounts(sql, secret, undefined, (msg, f) => logger.info(msg, f as never), accessApproval ? (stick) => waitsForOwner(sql, stick) : undefined);
  });
  let untrainedEarlier = 0;
  let gendersSeen = "";
  const ensureBrief = () =>
    Promise.all([
      ensureMorningBrief(sql, clock, wakeRoutine)
        .then(() => syncBriefAudience(sql))
        .catch((error) => logger.error("morning brief setup failed", error)),
      moveInboxWatches(sql).catch((error) => logger.error("inbox watch setup failed", error)),
      // Every company's permanent Market watch, never the hub team's, and its Monday check (market-watch.ts).
      leadSticks(sql)
        .then((leads) => ensureMarketWatchRoutines(sql, leads, clock, wakeRoutine))
        .catch((error) => logger.error("market watch setup failed", error)),
      // Each Stick's own Pulsar account, for Sticks made outside signup such as the hub's (stick-account-ensure.ts).
      (async () => {
        const secret = engineSecretFrom(dir);
        if (!secret) return;
        await ensureAccounts();
        // Its organization's people may direct it, or Pulsar refuses every ask they make.
        await syncStickDirectors(sql, secret, undefined, (msg, f) => logger.info(msg, f as never));
        // The accounts of Sticks that are gone, such as a board's after its meeting, are switched off (stick-account-close.ts).
        await closeGoneAccounts(sql, secret, undefined, (msg, f) => logger.info(msg, f as never));
      })()
        .catch((error) => logger.error("stick accounts failed", error))
        // Each business's space goes by its company's name, unless its owner named it (company-name.ts). After the
        // accounts, not beside them: on a new engine both would make the table of caller keys at the same moment.
        .then(async () => {
          const secret = engineSecretFrom(dir);
          const spaces = secret ? await ensureSpaceNames(sql, secret) : 0;
          if (spaces) logger.info("spaces took their company's name", { spaces } as never);
        })
        .catch((error) => logger.error("space names failed", error)),
      offeredOnOwnClock(sql, clock, wakeRoutine).catch((error) => logger.error("offered work's clock failed", error)),
      // The chief of staff's Monday review of goals and scorecard (weekly-review.ts).
      ensureWeeklyReview(sql, clock, wakeRoutine).catch((error) => logger.error("weekly review setup failed", error)),
      // Every Stick is a man or a woman, and one we named is drawn as its name says (stick-genders.ts); the log names, by id, those an owner has to pick.
      ensureStickGenders(sql)
        .then(({ mended, differ, chance }) => {
          const seen = JSON.stringify([differ, chance]);
          if (mended.length || seen !== gendersSeen) logger.info("stick names and drawings", { mended, differ, chance } as never);
          gendersSeen = seen;
        })
        .catch((error) => logger.error("stick genders failed", error))
        // The business's Ethan gets a name of its own, once (two-ethans.ts).
        .then(() => renameSecondEthan(sql))
        .then((sticks) => sticks.length && logger.info("Sticks that got a name of their own", { sticks } as never))
        .catch((error) => logger.error("a second name failed", error)),
      // Few free names left: a Names Stick adds more. Not waited for, so a slow answer holds nothing up.
      Promise.resolve(void keepNames?.().catch((error) => logger.error("names list check failed", error))),
      // A Stick with enough good jobs is ready for its v2 look, which it gets when its owner sees it change (stick-v2.ts).
      ensureV2Looks(sql)
        .then((sticks) => sticks.length && logger.info("Sticks ready for their v2 look", { sticks } as never))
        .catch((error) => logger.error("v2 looks failed", error)),
      // The owner's first Stick invites them to personalise it, once (personalize.ts).
      // One after the other: both rewrite a Stick's instructions.
      ensurePersonalizeOffer(sql, clock, wakeRoutine)
        .catch((error) => logger.error("personalise offer failed", error))
        // Only the chief of staff and HR Sticks make new Sticks (hiring.ts).
        .then(() => ensureHiringRule(sql))
        .catch((error) => logger.error("hiring rule failed", error))
        // The training for each Stick's job and its company's country rules (stick-training.ts).
        .then(async () => {
          const secret = engineSecretFrom(dir);
          if (!secret) return;
          const pass = await ensureRoleTraining(sql, secret, { earlier: trainEarlierOn(env), log: (msg, f) => logger.info(msg, f as never) });
          if (pass.waiting.length !== untrainedEarlier) logger.info("earlier Sticks without role training", { sticks: pass.waiting.length } as never);
          untrainedEarlier = pass.waiting.length;
        })
        .catch((error) => logger.error("role training failed", error)),
    ]);
  // Every chief of staff works on Everyday (chief-model.ts, Ray 2026-12-27). Every minute, so a new one has it for its
  // first talks. The model is run by the gateway, so without one nothing is given.
  const chiefsWhere = chiefsOnEveryday(env.STICKS_CHIEFS_ON_EVERYDAY);
  const everyday = env.STICKS_GATEWAY_URL?.trim() ? everydayModel(parseAutoTiers(env.STICKS_AUTO_MODELS)) : undefined;
  const chiefModels = () =>
    putChiefsOnEveryday(sql, everyday, chiefsWhere, env)
      .then((sticks) => sticks.length && logger.info("chiefs of staff on Everyday", { sticks } as never))
      .catch((error) => logger.error("the chiefs' model failed", error));
  await chiefModels();
  setInterval(() => void chiefModels(), 60_000).unref();
  await ensureBrief();
  const briefTimer = setInterval(() => void ensureBrief(), 15 * 60_000);
  briefTimer.unref();

  // A waiting run with nothing to answer (no open question, or one that shows nothing) gets no card in the app and
  // would wait for good; every 15 minutes such waits end the way upstream ends a stale one (unanswerable-waits.ts,
  // queue item 29).
  const waitsCheck = () =>
    endUnanswerableWaits({
      prisma: handles.prisma,
      realtime,
      asSystem: (fn) => runAsSystem("sticks unanswerable waits", fn),
      log: (line) => logger.warn(line),
    }).catch((error) => logger.error("unanswerable waits check failed", error));
  // While a Stick uses somebody's own computer, and until they say yes elsewhere, that computer only reads (held-sign-ins.ts,
  // agent queue item 490).
  await ensureSignInTables(sql);
  const oc = new OwnerComputer();
  const computerCards = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} });
  const asComputer = <T>(fn: () => Promise<T>) => runAsSystem("sticks computer card", fn);
  const heldSignIns = new HeldSignIns({
    query: sql,
    pulsar: async (org, path, body) => {
      const secret = engineSecretFrom(dir);
      const target = await targetForOrg(sql, org, pulsarSocket);
      if (!secret || !target) throw new Error("this business's Pulsar is not known");
      return pulsarCall(target, path, secret, body, 10_000);
    },
    live: (botId, login) => oc.status(botId).login === login,
    postAsk: (to, stick) =>
      asComputer(async () => {
        const card = (words: string) => [{ kind: "ask", text: words, detail: DONE_DETAIL, status: "pending", actions: [{ ...MAY_ANSWER }] }];
        const own = await computerCards.postBlocks(to, card(doneWords()), DONE_TASK);
        if (own) return own;
        const other = await handles.prisma.thread.findFirst({ where: { spaceId: to.spaceId, userId: to.userId, botId: { not: null } }, orderBy: { createdAt: "asc" }, select: { botId: true } });
        return other?.botId ? computerCards.postBlocks({ ...to, id: other.botId }, card(doneWords(stick)), DONE_TASK) : undefined;
      }),
    closeAsk: (a) => asComputer(() => computerCards.closeAsk(a)),
    waits: async (runId) => ((await sql(`SELECT 1 FROM runs WHERE id = $1 AND status = 'waiting_input'`, [runId])) as unknown[]).length > 0,
    log: (msg, error) => logger.error(msg, error),
  });
  const typedCounts = (userId: string) => heldSignIns.typedCounts(userId);
  askAnswerHooks.push((input) => heldSignIns.answer(input));
  pressOnlyCards.push((runId) => heldSignIns.pressOnly(runId));
  heldRefused.told = (login) => heldSignIns.again(login);
  const computerLook = () => void heldSignIns.look().catch((error) => logger.error("the look after people's computers failed", error));
  computerLook(); // an update ended whatever a Stick was doing there
  setInterval(computerLook, SWEEP_MS).unref();

  // Cards that were put up more than once for the same step: the newest stays (open-cards.ts, agent queue item 1330).
  const openCardDeps: OpenCardDeps = {
    prisma: handles.prisma,
    realtime,
    asSystem: (fn) => runAsSystem("sticks open cards", fn),
    answer: async (input) => {
      const given = await answerRunInput(handles.prisma, input, realtime);
      if (given) await handles.jobs.enqueue(runContinueJob(input.runId));
      return given;
    },
    typedCounts,
    log: (line) => logger.info(line),
  };
  const cardsCheck = () => tidyCards(openCardDeps).catch((error) => logger.error("open cards check failed", error));
  const waitsTimer = setInterval(() => void waitsCheck().then(cardsCheck), UNANSWERABLE_EVERY_MS);
  waitsTimer.unref();
  setTimeout(() => void waitsCheck().then(cardsCheck), 2 * 60_000).unref();

  // A phone login that older apps saved with our own phone server's name gets our mark instead, so the name is kept on
  // the hub alone and nobody sees it (phone-host.ts, agent queue item 482).
  const ownPhoneLines = async () => {
    const secret = engineSecretFrom(dir);
    if (!secret) return;
    const marked = await adoptOurPhoneLines({ query: sql, secret, ...(pulsarSocket ? { socketPath: pulsarSocket } : {}) });
    if (marked > 0) logger.info("phone lines now follow the hub's setting", { lines: marked } as never);
  };
  const phoneLines = () => void ownPhoneLines().catch((error) => logger.error("phone lines check failed", error));
  setTimeout(phoneLines, 60_000).unref();
  setInterval(phoneLines, ADOPT_EVERY_MS).unref();

  // What Pulsar keeps of a chat goes once the chat is deleted or emptied (chat-memory-forget.ts, agent queue item 1019).
  if (meterRuns) {
    const forgetGone = () =>
      void forgetGoneChats({ query: sql, secret: creditsSecret!, ...(pulsarSocket ? { fallback: { socketPath: pulsarSocket, tenant: env.STICKS_TENANT?.trim() ?? "" } } : {}) })
        .then(({ forgotten, failed }) => {
          if (forgotten > 0) logger.info("what was kept of deleted or emptied chats is gone", { chats: forgotten } as never);
          if (failed.length > 0) logger.warn("chats to forget: tried again at the next look", { failed } as never);
        })
        .catch((error) => logger.error("chats to forget check failed", error));
    setTimeout(forgetGone, 3 * 60_000).unref();
    setInterval(forgetGone, FORGET_EVERY_MS).unref();
  }

  // What our own tables keep of a chat goes with it too (chat-rest.ts, agent queue item 1098 (c)). The first look comes at
  // once: it writes down since when, and leaves alone what was stored before.
  const chatRest = restMode(env);
  const restLook = () =>
    void forgetChatRest(sql, chatRest)
      .then((gone) => {
        if (Object.keys(gone).length > 0) logger.info("what was left of deleted or emptied chats is gone", gone as never);
      })
      .catch((error) => logger.error("the look for what is left of chats failed", error));
  restLook();
  setInterval(restLook, REST_EVERY_MS).unref();

  // Settings from Pulsar (brief task 11): stored settings first, then a pull from STICKS_SETTINGS_URL when set.
  // A failed pull keeps the stored settings. Pulsar also pushes changes to POST /internal/settings.
  const settings = new SettingsStore(sql);
  await settings.load();
  const settingsUrl = env.STICKS_SETTINGS_URL?.trim();
  if (settingsUrl) {
    const secret = engineSecretFrom(dir);
    if (secret) {
      await pullSettings(settingsUrl, secret)
        .then((payload) => settings.update(payload))
        .catch((error) => logger.error("settings pull failed; keeping the stored settings", error));
    }
  }
  // Caller keys (caller-keys.ts): a tenant docker holds only its own key, never the engine's secret. The server agent
  // mints one per docker with the engine secret; a key reaches only the routes its Pulsar needs, for its own sites.
  handles.app.use("/internal/*", async (c, next) => {
    const h = c.req.header("authorization");
    const caller = h?.startsWith("Bearer sck_") ? await callerOfKey(sql, h.slice("Bearer ".length)) : undefined;
    if (!h || caller === undefined) return next();
    const body = c.req.method === "GET" ? {} : (((await c.req.raw.clone().json().catch(() => ({}))) ?? {}) as Record<string, unknown>);
    try {
      await authorizeCaller(sql, caller, { method: c.req.method, path: c.req.path, query: (k) => c.req.query(k), body }, (stick) => pulsarSiteForStick(sql, stick));
    } catch (error) {
      if (error instanceof CallerKeyError) return c.json({ error: error.message }, error.status);
      throw error;
    }
    noteAccessor({ caller });
    return callerScope.run({ bearer: h }, () => next());
  });
  handles.app.post("/internal/settings", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!secret) return c.json({ error: "engine secret not provisioned" }, 503);
    if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    try {
      return c.json(await settings.update(await c.req.json()));
    } catch (error) {
      if (error instanceof SettingsError || error instanceof SyntaxError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  handles.app.post("/internal/callers", async (c) => {
    const s = engineSecretFrom(dir);
    // The engine secret itself, never a caller key (callerScope is empty here: this route is not in CALLER_ROUTES).
    if (s === undefined || !bearerMatches(c.req.header("authorization"), s)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    try {
      return c.json({ key: await mintCaller(sql, body.name) });
    } catch (error) {
      if (error instanceof CallerKeyError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  // A site set up for a docker, before the docker registers it (caller-keys.ts): {caller, site}, engine secret only.
  handles.app.post("/internal/callers/revoke", async (c) => {
    const s = engineSecretFrom(dir);
    // Engine secret only, as minting is: a revoke is a containment step, never open to a caller key.
    if (s === undefined || !bearerMatches(c.req.header("authorization"), s)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    try {
      const revoked = await revokeCaller(sql, body.name);
      return revoked ? c.json({ revoked: true }) : c.json({ error: "no such caller" }, 404);
    } catch (error) {
      if (error instanceof CallerKeyError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  handles.app.post("/internal/callers/sites", async (c) => {
    const s = engineSecretFrom(dir);
    if (s === undefined || !bearerMatches(c.req.header("authorization"), s)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { caller?: unknown; site?: unknown };
    try {
      await preBindSite(sql, body.caller, body.site);
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof CallerKeyError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  // A site moved to another docker (the server agent's move restore): bind it to that docker's key and tell the engine
  // where its Pulsar listens now. {site, caller, pulsar_url}, engine secret only.
  handles.app.post("/internal/tenants/move", async (c) => {
    const s = engineSecretFrom(dir);
    if (s === undefined || !bearerMatches(c.req.header("authorization"), s)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { site?: unknown; caller?: unknown; pulsar_url?: unknown };
    const site = typeof body.site === "string" ? body.site.trim().toLowerCase() : "";
    const t = site ? (knownTenant(site) ?? (await tenantBySite(sql, site))) : undefined;
    if (!t) return c.json({ error: "unknown site" }, 404);
    try {
      const url = validPulsarUrl(body.pulsar_url);
      await rebindSite(sql, body.caller, site);
      return c.json({ tenant: t.tenant, pulsar_url: await setTenantPulsar(sql, t.tenant, url) });
    } catch (error) {
      if (error instanceof CallerKeyError) return c.json({ error: error.message }, error.status);
      if (error instanceof PulsarLinkError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  // Credits (brief task 12): settle runs a crash left unsettled. Runs reserve and settle through pulsar-credits.ts.
  if (meterRuns) {
    await settleLeftovers(runTransport(), sql)
      .then((n) => n && console.log(JSON.stringify({ msg: "settled runs left unsettled", count: n })))
      .catch((error) => logger.error("credits boot settle failed; will retry next boot", error));
  }

  // Chat runs are metered through Pulsar (patch 0018): the first model call reserves, the finish settles, and a
  // refusal records the pause with its chat. Off when there is no socket or secret (runs are unmetered, as before).
  const runCredits =
    meterRuns
      ? creditsRunHook(
          runTransport(),
          sql,
          async (runId) =>
            isSupportRun(runId) ? await stickOfSupport(sql, runId) :
            (await runAsSystem("credits: the run's Stick", () => handles.prisma.run.findUnique({ where: { id: runId }, select: { botId: true } })))?.botId,
          // Wrap up near the limit (credits-wrap-up.ts, Ray 2026-12-17): the percent of the period's credits used.
          { percent: wrapUpPercent(env.STICKS_CREDITS_WRAP_UP_PERCENT) },
        )
      : undefined;
  // AI work that no credit is taken for is counted, and the summaries of chats among it run on the cheapest Auto model
  // (uncharged-calls.ts, patch 0135, agent queue item 753). Without the gateway there is no Auto list to go by.
  await startUncharged(sql).catch((error) => logger.error("the count of uncharged AI work is not ready", error));
  const cheapestModel = env.STICKS_GATEWAY_URL?.trim() ? parseAutoTiers(env.STICKS_AUTO_MODELS ?? "")[0] : undefined;
  sticksSummaryModels[0] = (model) => summaryModel(cheapestModel, model);
  // A Stick looks up its business's credits (credits-look.ts, Ray 2026-12-24): check_credits, and the figures at the
  // start of a turn that needs them. ownDay is set with the day limit below.
  let ownDay: ((botId: string, now: Date) => Promise<OwnDay>) | undefined;
  const creditsLook = new CreditsLook({
    query: sql,
    transport: (org) => (meterRuns ? orgCreditsTransport(sql, creditsSecret!, org, pulsarSocket) : undefined),
    day: async (botId, now) => ownDay?.(botId, now),
    percent: wrapUpPercent(env.STICKS_CREDITS_WRAP_UP_PERCENT),
    somebodyAsked: async (botId, runId) => (await askerFor(botId, runId, false))?.covers(CREDITS_LOOK_TOOL) === true,
  });
  sticksRunNotes.push(creditsLook.note);
  // Every Stick writes as people do on WhatsApp (chat-style.ts, Ray 2026-12-29), on each turn that a person waits on.
  sticksRunNotes.push((r) =>
    chatStyleNote(
      {
        instructions: async (stick) => ((await sql(`SELECT instructions FROM bots WHERE id = $1`, [stick])) as Array<{ instructions: string | null }>)[0]?.instructions,
        conversational: isConversationalRun,
      },
      r,
    ),
  );
  // A chief of staff changes what a teammate does by itself, with one card (teammate-brief.ts, Ray 2027-01-02).
  sticksRunNotes.push((r) => chiefBriefNote(sql, r, isConversationalRun));
  handles.app.get(CREDITS_LOOK_PATH, async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const stick = c.req.header("x-sticks-stick") ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
    return c.json(await creditsLook.answer(stick, c.req.header("x-sticks-thread") ?? "", stepsOf(c.req.query("steps")), Boolean(c.req.header("x-sticks-requested-by"))));
  });
  // Auto is a router (Ray 2026-12-06): when a run starts on the cheapest model, that model reads the user's task and
  // names the family to use (STICKS_AUTO_MODELS, cheapest first, provider/id). Off unless 2+ models and the gateway.
  {
    const tiers = parseAutoTiers(env.STICKS_AUTO_MODELS ?? "");
    const autoGateway = env.STICKS_GATEWAY_URL?.trim();
    if (tiers.length >= 2 && autoGateway) {
      sticksModelChoosers.push(
        autoModelChooser({
          tiers,
          work: (run) =>
            workOfRun(sql, run, async (threadId) => {
              const m = await runAsSystem("auto: latest user task", () =>
                handles.prisma.message.findFirst({ where: { threadId, role: "user" }, orderBy: { seq: "desc" }, select: { blocks: true } }),
              );
              return m ? blocksText(m.blocks) : undefined;
            }),
          ask: gatewayAsk({ baseFor: (p) => gatewayUrlFor(autoGateway, p), headersFor: (p) => gatewayHeaders(p, readGatewayKey(dir, env)), answered: countUncharged(sql, "model_choice") }),
          log: (msg, data) => console.log(JSON.stringify({ msg, ...data })),
          record: (choice) => {
            void (async () => {
              await sql(HARNESS_EVENTS_TABLE_SQL, []);
              const owner = (await sql(`SELECT "botId" FROM threads WHERE id = $1`, [choice.threadId])) as { botId?: string }[];
              await safeRecorder(sql)({ kind: "route", stick: owner[0]?.botId ?? "", thread: choice.threadId, run: choice.runId, family: choice.family, reason: choice.reason });
            })().catch(() => {});
          },
        }),
      );
    }
  }

  // A second look before risky steps, and more thinking after hard ones (second-look.ts, queue item 60). The check
  // uses the cheapest Auto model (the first of STICKS_AUTO_MODELS) through the gateway; STICKS_SECOND_LOOK=off
  // switches the check off. The thinking boost needs no model of its own (patch 0074).
  const hardSteps = new ThinkHarder();
  const secondLookHolds = new SecondLookHolds();
  const harnessEvent = safeRecorder(sql, (msg, f) => console.log(JSON.stringify({ msg, ...f })));
  await sql(HARNESS_EVENTS_TABLE_SQL, []).catch((error) => console.log(JSON.stringify({ msg: "harness events table not made", error: String(error) })));
  sticksThinkingBoosts.push(thinkingBoost(hardSteps, harnessEvent));
  // Learn from runs (run-examples.ts, queue item 58): a good chat run is kept as an example for the Stick's role and
  // tools, and the closest ones go at the end of the same person's later runs (patch 0075); a failed one becomes a
  // role eval case. STICKS_RUN_EXAMPLES=off stops showing examples (they are still kept).
  const examples: ExampleDeps = {
    sql,
    blocksText,
    read: prismaExampleReader(handles.prisma, blocksText, (fn) => runAsSystem("sticks run examples", fn)),
  };
  await ensureExampleTables(sql).catch((error) => console.log(JSON.stringify({ msg: "run example tables not made", error: String(error) })));
  runFinishedHooks.push(async (e) => {
    const judged = await learnFromRun(examples, e);
    if (judged.kind !== "skip") console.log(JSON.stringify({ msg: "learned from run", bot: e.botId, run: e.runId, kind: judged.kind }));
  });
  const secondLookAsk = (() => {
    const gatewayUrl = env.STICKS_GATEWAY_URL?.trim();
    const cheapest = (() => {
      try {
        return parseAutoTiers(env.STICKS_AUTO_MODELS ?? "")[0];
      } catch {
        return undefined;
      }
    })();
    if (env.STICKS_SECOND_LOOK?.trim().toLowerCase() === "off" || !gatewayUrl || !cheapest) return undefined;
    const ask = gatewayAsk({ baseFor: (p) => gatewayUrlFor(gatewayUrl, p), headersFor: (p) => gatewayHeaders(p, readGatewayKey(dir, env)), maxTokens: SECOND_LOOK_TOKENS, answered: countUncharged(sql, "second_look") });
    return (prompt: string, thread: string) => ask(cheapest, prompt, thread);
  })();
  // Per-model profile (model-profile.ts, queue item 61): fix-it tries, thinking after a hard step and which risky steps
  // get the second look follow the model the chat's newest run is on. STICKS_MODEL_PROFILES changes the pick.
  const profileRules = parseProfileRules(env.STICKS_MODEL_PROFILES);
  if (profileRules.skipped.length) console.log(JSON.stringify({ msg: "STICKS_MODEL_PROFILES entries skipped", skipped: profileRules.skipped }));
  // Step size and prompt length per profile (patch 0079); unset by default, so runs keep today's limits.
  const profileLimits = parseProfileLimits(env.STICKS_MODEL_PROFILE_LIMITS);
  if (profileLimits.skipped.length) console.log(JSON.stringify({ msg: "STICKS_MODEL_PROFILE_LIMITS entries skipped", skipped: profileLimits.skipped }));
  const profiles = profileLimits.profiles;
  sticksRunLimits.push((r) => runLimitsFor(profileFor(r.model.id, profileRules.rules, profiles)));
  const profileOfThread = threadProfile(async (threadId) => {
    const run = await runAsSystem("model profile: the chat's newest run", () =>
      handles.prisma.run.findFirst({ where: { threadId }, orderBy: { createdAt: "desc" }, select: { modelId: true } }),
    );
    return run?.modelId ?? undefined;
  }, profileRules.rules, profiles);
  // Earlier requests that went well (run-examples.ts, queue item 58) are a small-model help, like the rails above: a
  // large model gets none, which also saves its tokens.
  if (env.STICKS_RUN_EXAMPLES?.trim().toLowerCase() !== "off") {
    sticksRunNotes.push(async (r) => (profileFor(r.model.id, profileRules.rules, profiles).name === "small" ? examplesForRun(examples, r) : undefined));
  }
  const secondLookDeps = {
    ask: secondLookAsk,
    profile: profileOfThread,
    asked: async (threadId: string) => {
      const rows = await runAsSystem("second look: the person's newest messages", () =>
        handles.prisma.message.findMany({ where: { threadId, role: "user" }, orderBy: { seq: "desc" }, take: 3, select: { blocks: true, seq: true, authorUserId: true } }),
      );
      // Only a message a person wrote releases a held step (an automated "continue" does not).
      const byPerson = rows.filter((r) => r.authorUserId).map((r) => r.seq);
      return { texts: rows.map((r) => blocksText(r.blocks)).filter(Boolean).reverse(), newest: byPerson.length ? Math.max(...byPerson) : -1 };
    },
    record: harnessEvent,
    holds: secondLookHolds,
    hard: hardSteps,
  };
  // What a run does itself, without the engine's tools (an email from a Stick's own address, an app of another maker),
  // gets the same look (patch 0136).
  sticksStepLooks.push(async ({ stick, thread, tool, args, app }) => {
    const look = await secondLook(secondLookDeps, { stick, thread, tool, args, ...(app ? { app } : {}) });
    return look.ok ? undefined : look.reply;
  });

  let codeJobs: CodeJobs | undefined;
  let roomJobs: RoomJobCredits | undefined;
  if (runCredits) {
    // A code job ends at the credits a person gave it (code-jobs.ts), a job from another business at its own (room-job-credits.ts), before the business's own are looked at.
    sticksCallObservers.push((scope) => {
      const observer = runCredits.observer(scope);
      return { ...observer, beforeCall: async (call) => (await codeJobs?.beforeCall(call.runId), await roomJobs?.beforeCall(call.runId), observer.beforeCall(call)) };
    });
    // Near the limit each run is asked once to wrap up, after its tools (patch 0071).
    sticksTurnSteers.push(runCredits.steer);
    // A Stick that wrapped up waits for the renewal: its routines skip until then (the schedule is kept).
    routineGates.push(async (routine) => !(await wrappedUp(sql, routine.botId)));
    const window = async (threadId: string) => {
      const t = await handles.prisma.thread.findUniqueOrThrow({ where: { id: threadId }, select: { historyCompactedUpToSeq: true, historyCompactionGeneration: true } });
      return { upToSeq: t.historyCompactedUpToSeq, generation: t.historyCompactionGeneration };
    };
    // As the system: the run that ended was one person's, and the summary is of all of the business's chats of today.
    const early = (org: string) =>
      runAsSystem("credits low: a business's chats of today", async () => {
        const now = new Date();
        const r = await summariseEarly(await chatsOfToday(sql, org, clock, now), now.toISOString().slice(0, 10), {
          summarise: async (chatId) => (await summariseThrough(compactChat, readChat, chatId)).summary,
          remember: engram!.remember,
          window,
          putBack: (id, now, before) =>
            handles.prisma.thread.updateMany({
              where: { id, historyCompactedUpToSeq: now.upToSeq, historyCompactionGeneration: now.generation },
              data: { historyCompactedUpToSeq: before.upToSeq },
            }),
        });
        console.log(JSON.stringify({ msg: "credits low: early summary", remembered: r.remembered.length, failed: r.failed.length }));
      });
    setInterval(() => void runCredits.settleStopped().catch((error) => logger.error("credits of stopped runs not settled; trying again", error)), 60_000).unref();
    runFinishedHooks.push(async (e) => {
      await runCredits.finished(e);
      // The business's credits low: summarise its chats of today into Engram now, once per low event (credits-low.ts).
      const org = await payingOrg(sql, e.spaceId);
      if (org) await summariseOnceWhenLow(orgCreditsTransport(sql, creditsSecret!, org, pulsarSocket), sql, org, early);
    });
  }
  // "Done" only when a check ran (checked-before-done.ts, queue item 88): a run that made or changed something and has
  // not looked at it since is told once, after its tools, to check the result before it says done (patch 0082). A run
  // that ends with a change unchecked is written as unchecked_end. STICKS_CHECK_BEFORE_DONE=off switches it off.
  if (checkBeforeDoneOn(env)) {
    const checked = new CheckedBeforeDone(harnessEvent);
    sticksTurnSteers.push(checked.steer);
    runFinishedHooks.push(checked.finished);
  }
  // One finished answer (plain-answer.ts, patch 0130): a reply with a figure that nobody gave, a tool's name or talk
  // about the Stick's own rules is written again before the person has it, and dates read as people write them. The
  // check after the run (number-guard.ts) ends without a message once the reply is put right in its place.
  const plainAnswer = new PlainAnswer(new Set<string>([...ALL_STICK_TOOL_NAMES, ...BUILTIN_TOOL_NAMES]));
  if (env.STICKS_DRAFT_CHECK !== "off") sticksDraftChecks.push(plainAnswer.check);
  // Each time a Stick puts itself right is counted, by the kind of fault and the role (corrections.ts).
  await ensureCorrections(sql).catch((error) => console.log(JSON.stringify({ msg: "correction tables not made", error: String(error) })));
  const corrections = new Corrections({
    query: sql, prisma: handles.prisma, record: harnessEvent, secret: engineSecretFrom(dir),
    isOwner: (user) => isPlatformOwner(user, env),
    asSystem: (fn) => runAsSystem("a Stick's own corrections", fn),
  });
  sticksReplyWords.push(plainDates);
  sticksQuietFollowUps.push((prompt) => prompt.startsWith(NUMBER_GUARD_MARKER));
  // Set once the follow-up deps exist (below): continues a paused Stick in the chat where it stopped.
  // The emails Sticks wait for (mail-tracking.ts). Set once Pulsar is linked; how a run is started in a chat, and whether a
  // Stick is at work, come from the blocks that keep those.
  let tracking: TrackingDeps | undefined;
  let startInChat: TrackingDeps["start"] | undefined;
  // The chiefs that report to the senior one, and whether a routine comes on a weekend day (weekly-briefing.ts, weekend-brief.ts).
  let chiefReports: ChiefReports | undefined;
  let briefComes: (routineId: string, at: Date) => Promise<boolean> = async () => true;
  let atWork: TrackingDeps["onDuty"] = async () => true;
  let wakePaused: ((botId: string, where: PausedRun, reason?: string) => Promise<void>) | undefined;

  /** Stops all work in a space for good. Nobody is in it any more, so there is no open chat to tell. */
  const pauseSpace = (why: string, spaceId: string) =>
    runAsSystem(why, async () => {
      await setSpacePaused(handles.prisma, spaceId, true);
      await cancelPausedSpaceRuns(handles.prisma, { notify: async () => {} }, spaceId);
    });

  // Delete account (account-delete.ts): the person's Pulsar posts {site, user} after deleting the Pulsar account.
  // Leave: it posts {site, user, apps} when they are taken off the business or their account there is switched off.
  // What they have open closes at once, a Stick on their own computer too.
  handles.app.post("/internal/users/:how{delete|leave}", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!secret) return c.json({ error: "engine secret not provisioned" }, 503);
    if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { site?: unknown; user?: unknown; apps?: unknown };
    if (typeof body.user !== "string" || !body.user) return c.json({ error: "user required" }, 400);
    // No site: the one-tenant engine, plain user ids; it is the platform's own when STICKS_TENANT is the hub's.
    const oneTenant = (env.STICKS_TENANT ?? "").trim();
    let t: Pick<Tenant, "userPrefix" | "legacy" | "platform"> & { spaceId?: string } = { userPrefix: oneTenant, legacy: true, platform: oneTenant === HUB_TENANT };
    if (typeof body.site === "string" && body.site) {
      const found = knownTenant(body.site) ?? (await tenantBySite(sql, body.site));
      if (!found) return c.json({ error: "unknown site" }, 404);
      t = found;
    }
    const enqueue = (job: Parameters<typeof handles.jobs.enqueue>[0]) => handles.jobs.enqueue(job);
    const closeAll = (userId: string) => {
      closeStreamsOf(userId);
      oc.endFor(userId);
      void heldSignIns.forget(userId).catch((error) => logger.error("a leaver's computer is still noted", error));
    };
    try {
      // Their private chats go first: afterwards nobody of theirs is left to delete them as. What fails here, the clock ends.
      await privateChats.endAllOf(leaverId(t, body.user)).catch((error) => logger.error("private chats of a leaver are left to the clock", error));
      if (c.req.param("how") === "leave") {
        closeAll(await leaveEngine(sql, t, body.user, body.apps === true, enqueue));
        // apps: taken off the business for good (a weaker role alone keeps their Stick), agent queue item 514.
        if (body.apps === true) await clearAssignmentsOf(sql, body.user, t.spaceId);
        return c.json({ left: true });
      }
      const id = engineUserId(t, body.user); // before the delete: the next one with this name has another
      const result = await deleteEngineAccount(sql, t, body.user, enqueue);
      closeAll(id);
      await clearAssignmentsOf(sql, body.user, t.spaceId);
      return c.json(result);
    } catch (e) {
      if (e instanceof AccountDeleteRefused) return c.json({ error: e.message }, 403);
      throw e;
    }
  });

  // Private chats that delete themselves (private-stick.ts; the routes are below, beside the other ones for a signed-in person).
  const privateChats = new PrivateChats({
    query: sql,
    pause: (spaceId) => pauseSpace("sticks private chat over", spaceId),
    deleteSpace: handles.deleteSpace,
    files: handles.artifacts,
    close: ({ userId }) => closeStreamsOf(userId),
    log: (msg, fields) => console.error(JSON.stringify({ level: "error", msg, ...fields })),
    env,
  });
  const privateLook = () => void privateChats.look().catch((error) => logger.error("the look after private chats failed", error));
  privateLook();
  setInterval(privateLook, PRIVATE_LOOK_MS).unref();

  // A business that leaves (tenant-leave.ts): its Pulsar posts {site} when it is switched off and {site, keep_days} once
  // its rows are gone; what the engine holds for it is erased after those days.
  await ownerSql(LEAVING_TABLE_SQL);
  const leaveHooks: LeaveHooks = {
    pause: (spaceId) => pauseSpace("sticks business left", spaceId),
    deleteOrganization: handles.deleteOrganization,
  };
  let erasing: Promise<unknown> | undefined; // one at a time
  const eraseLeavers = () =>
    (erasing ??= eraseDueTenants(sql, leaveHooks)
      .then((done) => {
        if (done.erased.length) console.log(JSON.stringify({ msg: "businesses that left were erased", sites: done.erased }));
      })
      .catch((error) => logger.error("erasing a business that left failed", error))
      .finally(() => {
        erasing = undefined;
      }));
  const leaversTimer = setInterval(() => void eraseLeavers(), 60 * 60_000);
  leaversTimer.unref();
  handles.app.post("/internal/tenants/leave", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!secret) return c.json({ error: "engine secret not provisioned" }, 503);
    if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { site?: unknown; keep_days?: unknown };
    if (typeof body.site !== "string" || !body.site) return c.json({ error: "site required" }, 400);
    try {
      const days = keepDays(body.keep_days);
      const out = await tenantLeaves(sql, body.site, days, leaveHooks);
      if (days === 0) void eraseLeavers();
      return c.json(out);
    } catch (e) {
      if (e instanceof LeaveUnknownSite) return c.json({ error: e.message }, 404);
      if (e instanceof LeaveRefused) return c.json({ error: e.message }, 403);
      throw e;
    }
  });

  // Credits renewed (a new cycle, a new day for a Stick's daily cap, or a top-up): Pulsar posts
  // {scope: "cycle" | "day" | "all"} with the engine secret, and every Stick stopped for credits carries on.
  // Waking a Stick needs the run hooks (with the v0.13.0 repin); until then it fails and the record stays.
  handles.app.post("/internal/credits/renewed", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!secret) return c.json({ error: "engine secret not provisioned" }, 503);
    if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { scope?: string; site?: unknown };
    const scope = body.scope === "day" || body.scope === "all" ? body.scope : "cycle";
    // A shared engine's Pulsar names its site, so only that tenant's Sticks wake. No site: a bundled engine.
    let org: string | undefined;
    if (typeof body.site === "string" && body.site) {
      const t = knownTenant(body.site) ?? (await tenantBySite(sql, body.site));
      if (!t) return c.json({ error: "unknown site" }, 404);
      org = t.orgId;
    }
    await recordRenewal(sql, scope, new Date(), org);
    await clearLowMarker(sql, org);
    const woken = await resumeAfterRenewal(sql, scope, async (botId, where, reason) => {
      if (!where || !wakePaused) throw new Error("no chat recorded for this pause, or follow-ups are not ready");
      await wakePaused(botId, where, reason);
    }, org);
    return c.json({ woken });
  });

  // Hub onboarding (control#204): only when STICKS_HUB_ONBOARDING=1. The chat page hands over the tenant's
  // onboarding token once (signed-in, not a guest); the plugin's three tools call the proxy routes, which add
  // the token. Callers must be signed in (any member) or hold the engine secret.
  const onboarding = onboardingEnabled(env);
  if (onboarding) {
    const signedIn = async (headers: Headers) => {
      const raw = sessionTokenFrom(headers);
      if (!raw) return false;
      const rows = (await sql(`SELECT 1 FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as unknown[];
      return rows.length > 0 && !(await isGuestSession(sql, raw));
    };
    // One cheap summary of the onboarding chat (Ray 2026-12-07): the cheapest Auto tier, once, at finish.
    const summaryTier = parseAutoTiers(env.STICKS_AUTO_MODELS ?? "")[0];
    const summaryGateway = env.STICKS_GATEWAY_URL?.trim();
    const onboardingSummary: OnboardingSummary | undefined =
      summaryTier && summaryGateway
        ? {
            summarise: (prompt, stickId) =>
              gatewayAsk({
                baseFor: (p) => gatewayUrlFor(summaryGateway, p),
                headersFor: (p) => gatewayHeaders(p, readGatewayKey()),
                maxTokens: 600,
                timeoutMs: 30_000,
                answered: countUncharged(sql, "setup_summary"),
              })(summaryTier, prompt, stickId),
            readChat: prismaChatReader(handles.prisma, (fn) => runAsSystem("sticks onboarding summary", fn)),
          }
        : undefined;
    await seedBuiltinPlugin(sqlDraftRepository(sql), BUILTIN_PLUGIN.hubOnboarding, onboardingPluginDocument(onboarding.engineUrl));
    const fail = (c: { json: (b: unknown, s: number) => Response }, error: unknown) => {
      if (error instanceof OnboardingError) return c.json({ error: error.message }, error.status);
      if (error instanceof SyntaxError) return c.json({ error: "body must be JSON" }, 400);
      throw error;
    };
    handles.app.post("/internal/onboarding/token", async (c) => {
      if (!(await signedIn(c.req.raw.headers))) return c.json({ error: "sign in first" }, 401);
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      if (!(await mayUseOnboardingToken(sql, person?.org))) return c.json({ error: "only the hub may set the onboarding token" }, 403);
      try {
        const body = (await c.req.json()) as { onboarding_token?: unknown };
        await saveOnboardingToken(sql, body?.onboarding_token);
        // The Onboarding Stick is made here, not at boot: a Stick needs an owner, and at boot nobody has signed in.
        const owner = (await sql(`SELECT "userId" FROM session WHERE token = $1 LIMIT 1`, [raw])) as Array<{ userId: string }>;
        const stickId = owner[0] ? await ensureOnboardingStick(sql, owner[0].userId) : undefined;
        return c.json({ ok: true, stickId: stickId ?? null });
      } catch (error) {
        return fail(c as never, error);
      }
    });
    // A signup whose one-minute cleanup was cut short by a restart is ended at boot, and every 10 minutes after.
    const sweep = () => sweepFinishedSessions(sql, new Date(Date.now() - 60_000), onboardingSummary).catch((error) => console.error("onboarding sweep failed", error));
    await sweep();
    setInterval(() => void sweep(), 10 * 60_000).unref();
    // The hub (Pulsar, engine secret) starts a signup's onboarding here, and again when the tenant comes back: its own
    // organization, user and Stick, and a fresh sign-in the hub's onboarding page chats with (onboarding-sessions.ts).
    handles.app.post("/internal/onboarding/sessions", async (c) => {
      const secret = engineSecretFrom(dir);
      if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
      const authSecret = env.BETTER_AUTH_SECRET?.trim();
      if (!authSecret) return c.json({ error: "BETTER_AUTH_SECRET is not set" }, 500);
      try {
        const body = (await c.req.json()) as { onboarding_token?: unknown; tenant?: unknown; site?: unknown; company?: unknown; ai_enabled?: unknown };
        // With tenant and site, the Stick is born in that tenant's own organization and kept at finish (Ray 2026-12-07).
        const tenant = body?.tenant !== undefined || body?.site !== undefined
          ? { tenant: body.tenant, site: body.site, company: body.company, aiEnabled: body.ai_enabled }
          : undefined;
        const started = await startOnboardingSession(sql, body?.onboarding_token, authSecret, new Date(), tenant);
        return c.json({ bearer: started.bearer, expiresAt: started.expiresAt.toISOString(), stickId: started.stickId });
      } catch (error) {
        return fail(c as never, error);
      }
    });
    // The onboarding Stick's built-in tools (patch 0025) land here over loopback with the engine secret and the
    // Stick's id. The token comes from the Stick's own session (hub) or the engine's one stored token (a tenant's
    // own engine), never from the model.
    handles.app.post("/internal/onboarding/stick/:tool", async (c) => {
      const secret = engineSecretFrom(dir);
      if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
      const tool = c.req.param("tool") as OnboardingTool;
      if (!["state", "save-answer", "finish"].includes(tool)) return c.json({ error: "unknown onboarding tool" }, 404);
      try {
        const body = (await c.req.json()) as { stick_id?: unknown; args?: unknown };
        const session = await sessionByStick(sql, body?.stick_id);
        let token = session?.token;
        if (!token) {
          const own = (await sql(`SELECT 1 FROM bots WHERE id = $1 AND "spawnKey" = $2`, [String(body?.stick_id ?? ""), ONBOARDING_SPAWN_KEY])) as unknown[];
          if (own.length) token = await readOnboardingToken(sql);
        }
        if (!token) return c.json({ error: "this Stick has no onboarding session" }, 404);
        const result = await callHub(onboarding.hubUrl, token, tool, body?.args ?? {});
        // Onboarding is a buffer (Ray, 4 Dec): once the hub says finished, the Stick and everything it made go.
        // A minute later, so the Stick's own turn (which made this call) can end first.
        if (tool === "finish") {
          if (session) await markSessionFinished(sql, session.key);
          const end = () => (session ? endOnboardingSession(sql, session.key, onboardingSummary) : removeOnboardingStick(sql).then(() => undefined));
          setTimeout(() => void end().catch((error) => console.error("onboarding cleanup failed", error)), 60_000).unref();
        }
        return c.json({ result });
      } catch (error) {
        return fail(c as never, error);
      }
    });
    for (const tool of ["state", "save-answer", "finish"] as OnboardingTool[]) {
      handles.app.post(`/internal/onboarding/${tool}`, async (c) => {
        const secret = engineSecretFrom(dir);
        const bySecret = secret !== undefined && bearerMatches(c.req.header("authorization"), secret);
        if (!bySecret) {
          if (!(await signedIn(c.req.raw.headers))) return c.json({ error: "unauthorized" }, 401);
          const raw = sessionTokenFrom(c.req.raw.headers);
          const person = raw ? await signedPersonOf(sql, raw) : undefined;
          if (!(await mayUseOnboardingToken(sql, person?.org))) return c.json({ error: "this onboarding is another business's" }, 403);
        }
        const token = await readOnboardingToken(sql);
        if (!token) return c.json({ error: "onboarding has not started: no onboarding token yet" }, 409);
        try {
          const text = await c.req.text();
          const result = await callHub(onboarding.hubUrl, token, tool, text ? JSON.parse(text) : {});
          // Onboarding is a buffer (Ray, 4 Dec): once the hub has the answers and says finished, the Stick goes.
          if (tool === "finish") await removeOnboardingStick(sql);
          return c.json({ result });
        } catch (error) {
          return fail(c as never, error);
        }
      });
    }
  }

  // A business's website chat (website-chat.ts, Ray 2026-12-26): Pulsar asks for one answer at a time, with the engine
  // secret. One plain model call, the cheapest Auto model: no run, no tools, no memory. Pulsar charges what it used.
  {
    const chatTiers = parseAutoTiers(env.STICKS_AUTO_MODELS ?? "");
    const chatGateway = env.STICKS_GATEWAY_URL?.trim();
    const call = chatGateway ? chatCall({ baseFor: (p) => gatewayUrlFor(chatGateway, p), headersFor: (p) => gatewayHeaders(p, readGatewayKey(dir, env)) }) : undefined;
    const chatDeps: WebsiteChatDeps = {
      stick: async (site, stick) => {
        const t = knownTenant(site) ?? (await tenantBySite(sql, site));
        if (!t) return undefined;
        const rows = (await sql(`SELECT name FROM bots WHERE id = $1 AND "spaceId" = $2 AND "archivedAt" IS NULL`, [stick, t.spaceId])) as Array<{ name: string }>;
        return rows[0]?.name;
      },
      whatsapp: WHATSAPP,
      // The business's own hours, which its Sticks keep too; Monday to Friday until somebody set them.
      open: async (site, now) => {
        const t = knownTenant(site) ?? (await tenantBySite(sql, site));
        if (!t) return undefined;
        const held = await new DutyStore(sql).companyHours(t.orgId);
        return withinHours(held?.hours ?? defaultCompanyHours("Africa/Johannesburg"), now);
      },
      model: () => {
        const tier = tierFor(chatTiers);
        return call && tier && { ask: (system, messages) => call(tier, system, messages), price: listPrice(createRuntimeModels().getModel(tier.provider, tier.id)?.cost) };
      },
      log: (msg, f) => logger.warn(msg, f as never),
    };
    // Both calls: Pulsar only, with the engine secret; what the visitor or the owner sent wrong is a 400 with its words.
    const forPulsar = (path: string, answer: (body: unknown) => Promise<object>) =>
      handles.app.post(path, async (c) => {
        const secret = engineSecretFrom(dir);
        if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        try {
          return c.json(await answer(await c.req.json().catch(() => ({}))));
        } catch (error) {
          if (error instanceof WebsiteChatError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
    forPulsar("/internal/website-chat/answer", (body) => answerVisitor(chatDeps, body));
    // A group on the owner's phone that is only read: which messages are what they want to hear of (phone-answer.ts).
    forPulsar("/internal/website-chat/group", (body) => groupFits(chatDeps.model(), body, chatDeps.log));
    // The owner switches the chat on: who answers, made for this business when it has nobody yet (website-chat-stick.ts).
    forPulsar("/internal/website-chat/stick", async (body) => {
      const b = (body ?? {}) as { site?: unknown; stick?: unknown };
      const site = typeof b.site === "string" ? b.site.trim().toLowerCase() : "";
      const t = site ? (knownTenant(site) ?? (await tenantBySite(sql, site))) : undefined;
      if (!t) throw new WebsiteChatError("no such business", 404);
      return { stick: (await chatStick(sql, t, typeof b.stick === "string" ? b.stick : undefined)) ?? null };
    });
  }

  // A pupil of a live lesson who asks for a person or may be in danger: the school hears of it (lesson-help.ts).
  const lessonHelp = new LessonHelp({
    query: sql,
    secret: () => engineSecretFrom(dir),
    pulsar: async (org, body) => {
      const target = await targetForOrg(sql, org, pulsarSocket);
      if (!target) return { ok: false, reason: "no_pulsar" };
      return pulsarCall(target, "/lessons/help", engineSecretFrom(dir) ?? "", body);
    },
    chiefs: () => businessChiefs(sql),
    postNote: (chief, words) =>
      runAsSystem("sticks lesson help", () => tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} }).postNote(chief, words)),
    log: (msg, f) => logger.warn(msg, f),
  });

  // Live lesson hosts (Ray, 4 Dec; lesson-runs.ts). The tenant's Pulsar starts and ends a run with the engine secret,
  // naming its site; the host Stick reads the taught script through patch 0026's tool, which lands on /stick/script.
  {
    const engineAuth = (header: string | undefined) => {
      const secret = engineSecretFrom(dir);
      return secret !== undefined && bearerMatches(header, secret);
    };
    const spaceOf = async (site: unknown) => {
      if (typeof site !== "string" || !site) throw new LessonRunError("site is required", 400);
      const t = knownTenant(site) ?? (await tenantBySite(sql, site));
      if (!t) throw new LessonRunError("unknown site", 404);
      return t.spaceId;
    };
    const orgOfSpace = async (spaceId: string) => {
      const rows = (await sql(`SELECT "organizationId" FROM spaces WHERE id = $1`, [spaceId])) as Array<{ organizationId: string }>;
      if (!rows[0]) throw new LessonRunError("unknown space", 404);
      return rows[0].organizationId;
    };
    const lessonFail = (c: { json: (b: unknown, s: number) => Response }, error: unknown) => {
      if (error instanceof LessonRunError || error instanceof LessonHostError) return c.json({ error: error.message }, error.status as never);
      if (error instanceof SyntaxError) return c.json({ error: "body must be JSON" }, 400);
      throw error;
    };
    handles.app.post("/internal/lessons/start", async (c) => {
      if (!engineAuth(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      try {
        const body = (await c.req.json()) as { site?: unknown; lesson_run_id?: unknown; title?: unknown; script?: unknown; started_at?: unknown; library?: unknown; recorded?: unknown };
        // Every lesson is simulated (Ray, 6 Dec). A scheduled run (three a day) gets a host; a lesson opened from the
        // library gets no host and no chat. `recorded` is the older name for `library`.
        if (body.library === true || body.recorded === true) return c.json({ error: "library lessons get no host" }, 400);
        const spaceId = await spaceOf(body.site);
        const script = parseScript(body.script);
        const startedAt = typeof body.started_at === "string" && !Number.isNaN(Date.parse(body.started_at)) ? new Date(body.started_at) : new Date();
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Lesson";
        // The host lives in an organization of its own with a synthetic owner, so students signed in to chat with it
        // reach nothing of the school's and see no real staff name or email. A retried start reuses the run's space.
        const runId = String(body.lesson_run_id);
        const existing = await lessonRun(sql, spaceId, runId);
        const hostOwner = (await sql(`SELECT "userId" FROM bots WHERE "spaceId" = $1 AND "spawnKey" = $2 LIMIT 1`, [existing?.hostSpaceId ?? "", lessonHostSpawnKey(runId)])) as Array<{ userId: string }>;
        const lesson = existing?.hostSpaceId && hostOwner[0]
          ? { spaceId: existing.hostSpaceId, ownerId: hostOwner[0].userId }
          : await ensureLessonSpace(sql, { lessonRunId: body.lesson_run_id, lessonTitle: title });
        const hostSpaceId = lesson.spaceId;
        const host = await createLessonHost(sql, { spaceId: hostSpaceId, userId: lesson.ownerId, lessonRunId: body.lesson_run_id, lessonTitle: title });
        await saveLessonRun(sql, { stickId: host.id, spaceId, runId, startedAt, script, hostSpaceId });
        return c.json({ stickId: host.id, created: host.created });
      } catch (error) {
        return lessonFail(c as never, error);
      }
    });
    handles.app.post("/internal/lessons/end", async (c) => {
      if (!engineAuth(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      try {
        const body = (await c.req.json()) as { site?: unknown; lesson_run_id?: unknown };
        const spaceId = await spaceOf(body.site);
        const run = await lessonRun(sql, spaceId, String(body.lesson_run_id));
        return c.json({ removed: await endLesson(sql, { spaceId, runId: String(body.lesson_run_id), hostSpaceId: run?.hostSpaceId ?? null }) });
      } catch (error) {
        return lessonFail(c as never, error);
      }
    });
    // The tenant's Pulsar signs a student in to chat with a live run's host (engine secret): a member sign-in to the
    // host's own space only, ending when the run ends (the student's engine user is removed with the space).
    handles.app.post("/internal/lessons/signin", async (c) => {
      if (!engineAuth(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const authSecret = env.BETTER_AUTH_SECRET?.trim();
      if (!authSecret) return c.json({ error: "BETTER_AUTH_SECRET is not set" }, 500);
      try {
        const body = (await c.req.json()) as { site?: unknown; lesson_run_id?: unknown; student?: unknown };
        if (typeof body.student !== "string" || !/^[A-Za-z0-9_.@-]{1,140}$/.test(body.student)) return c.json({ error: "student is invalid" }, 400);
        const spaceId = await spaceOf(body.site);
        const run = await lessonRun(sql, spaceId, String(body.lesson_run_id));
        if (!run?.hostSpaceId) return c.json({ error: "this lesson has no live host" }, 404);
        const orgId = await orgOfSpace(run.hostSpaceId);
        // Named after the lesson too: a pupil whose next lesson begins before the last one is cleared away is in both.
        const userId = lessonStudentUserId(run.hostSpaceId, body.student);
        const signIn = await openPulsarSession(
          sql,
          { user: userId, role: "member", tenant: String(body.site), guest: false },
          authSecret,
          new Date(),
          { orgId, spaceId: run.hostSpaceId, userId, userPrefix: "lesson" },
        );
        return c.json({ bearer: signIn.bearer, expiresAt: signIn.expiresAt.toISOString(), stickId: run.stickId });
      } catch (error) {
        return lessonFail(c as never, error);
      }
    });
    handles.app.post("/internal/lessons/stick/script", async (c) => {
      if (!engineAuth(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown };
      const now = await scriptForStick(sql, body.stick_id);
      if (!now) return c.json({ error: "this Stick hosts no live lesson" }, 404);
      return c.json({ result: { minutes_in: now.elapsedMinutes, taught: now.taught.map((p) => p.text) } });
    });
    // The host noticed that a pupil asks for a person or may be in danger (patch 0127). It names the chat it is in; whose
    // chat that is, is looked up here.
    handles.app.post("/internal/lessons/stick/help", async (c) => {
      if (!engineAuth(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown; thread_id?: unknown; kind?: unknown };
      if (body.kind !== "danger" && body.kind !== "person") return c.json({ error: "kind must be danger or person" }, 400);
      const [chat] = (await sql(`SELECT "memberUserId" AS pupil FROM threads WHERE id = $1 AND "memberBotId" = $2`, [String(body.thread_id ?? ""), String(body.stick_id ?? "")])) as Array<{ pupil: string }>;
      if (!isLessonStudent(chat?.pupil)) return c.json({ error: "this is no pupil's chat" }, 404);
      const told = await lessonHelp.tell(chat!.pupil, body.kind).catch((error) => {
        logger.error("telling the school about a pupil failed", error);
        return false;
      });
      return c.json({ result: hostAnswer(told) });
    });
    const again = once(() => lessonHelp.tryAgain().catch((error) => logger.error("telling the school about a pupil again failed", error)));
    setInterval(() => void again(), TRY_AGAIN_EVERY_MS).unref();
    // A lesson that Pulsar never ends, because its record was deleted while it was on air (agent queue item 1046).
    const endOld = once(async () => {
      try {
        const ended = await endOldLessons(sql, (run, error) => logger.error(`ending the old lesson ${run.runId} failed, tried again at the next look`, error));
        if (ended.length > 0) logger.warn("ended live lessons that nobody ended", { runs: ended } as never);
      } catch (error) {
        logger.error("looking for lessons nobody ended failed", error);
      }
    });
    setInterval(() => void endOld(), END_OLD_LESSONS_EVERY_MS).unref();
  }

  // Hub feature switches (Ray 11-22). Pulsar posts the hub's resolved switches with the engine secret whenever they
  // change (core#1630); signed-in people and the engine read them. Everything is on until the hub says otherwise.
  await sql(FEATURES_TABLE_SQL, []);
  handles.app.post("/internal/features", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    // Pulsar sends its own site with each change (plan gating, Ray 12-04); without one it is the one-tenant default.
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const site = typeof body.site === "string" ? body.site.trim().toLowerCase() : "";
    const plan = await saveSitePlan(sql, site, body);
    await syncBriefAudience(sql).catch((error) => logger.error("brief audience sync failed", error));
    return c.json({ features: plan.features, allowed_plugins: plan.allowedPlugins });
  });
  // Operator mode (Ray 2026-12-09; operator.ts): Pulsar names the operator Stick and its shareholders for a site,
  // or bot_id null to stop. The brief switches audience at once, and again whenever the plan changes.
  handles.app.post("/internal/operator", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const site = typeof body.site === "string" ? body.site.trim().toLowerCase() : "";
    const rows = (await sql(`SELECT space_id FROM sticks_tenants WHERE site = $1`, [site]).catch(() => [])) as Array<{ space_id: string }>;
    const spaceId = rows[0]?.space_id;
    if (!spaceId) return c.json({ error: "unknown site" }, 404);
    const botId = typeof body.bot_id === "string" ? body.bot_id : null;
    if (botId) {
      const own = (await sql(`SELECT 1 FROM bots WHERE id = $1 AND "spaceId" = $2 AND "archivedAt" IS NULL`, [botId, spaceId])) as unknown[];
      if (!own.length) return c.json({ error: "no such Stick in this workspace" }, 404);
      if (!(await operatorAllowed(sql, site))) return c.json({ error: NOT_IN_PLAN }, 403);
    }
    try {
      await saveOperator(sql, spaceId, botId, body.shareholders);
    } catch (error) {
      if (error instanceof OperatorError) return c.json({ error: error.message }, 400);
      throw error;
    }
    return c.json({ changed: await syncBriefAudience(sql) });
  });
  // A new kind of error reached the hub's Error Log (core pulsar/error_watch.py, engine secret only): wake the hub's
  // reliability engineer once to find the cause (reliability-engineer-stick.ts). Seeing errors needs no Stick; only acting does.
  handles.app.post("/internal/bugs/new", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const signals = signalsFrom(await c.req.json().catch(() => ({})));
    if (!signals.length) return c.json({ error: "no signals" }, 400);
    const run = await wakeReliabilityEngineer(sql, signals, OLD_ZONE, wakeRoutine);
    return c.json({ woken: run !== undefined, run: run ?? null });
  });
  // How often Sticks put themselves right, and at what (corrections.ts). `words=1` adds the kept words of the platform
  // owner's own chats: Pulsar asks for those only when that owner is looking.
  handles.app.get(CORRECTIONS_PATH, async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const report = await correctionsReport(sql, Math.min(daysFrom(c.req.query("days")), 30));
    return c.json(c.req.query("words") === "1" ? { ...report, words: await correctionWords(sql, secret) } : report);
  });
  // How often Sticks fail, per day (reliability.ts), and the background jobs that gave up (durable-jobs.ts), for the
  // hub admin. Engine secret only. Replay sends jobs that gave up once more: one by id, a kind by name, or all.
  const engineSecretOk = (header: string | undefined) => {
    const secret = engineSecretFrom(dir);
    return secret !== undefined && bearerMatches(header, secret);
  };
  handles.app.get("/internal/reliability", async (c) => {
    if (!engineSecretOk(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    return c.json(await reliabilityReport(sql, daysFrom(c.req.query("days"))));
  });
  handles.app.get("/internal/jobs/dead", async (c) => {
    if (!engineSecretOk(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    return c.json(await deadJobs(sql));
  });
  handles.app.post("/internal/jobs/replay", async (c) => {
    if (!engineSecretOk(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    if (!queue) return c.json({ error: "no job queue to replay into" }, 409);
    const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; name?: unknown };
    const filter = {
      ...(typeof body.id === "string" && body.id ? { id: body.id } : {}),
      ...(typeof body.name === "string" && body.name ? { name: body.name } : {}),
    };
    return c.json({ replayed: await replayDeadJobs(sql, queue, filter) });
  });
  // The hub team's own space (hub-team.ts), for the person in it: the app lists its Sticks above every business's
  // space. Everyone else gets null.
  handles.app.get("/internal/hub-space", async (c) => {
    const raw = sessionTokenFrom(c.req.raw.headers);
    if (!raw || !((await sql(`SELECT 1 FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as unknown[]).length) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return c.json({ space: (await hubTeamSpaceFor(sql, raw)) ?? null });
  });
  handles.app.get("/internal/features", async (c) => {
    const secret = engineSecretFrom(dir);
    const bySecret = secret !== undefined && bearerMatches(c.req.header("authorization"), secret);
    const raw = sessionTokenFrom(c.req.raw.headers);
    const signed = raw ? ((await sql(`SELECT 1 FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as unknown[]).length > 0 && !(await isGuestSession(sql, raw)) : false;
    if (!bySecret && !signed) return c.json({ error: "unauthorized" }, 401);
    // A person sees their own tenant's plan; the engine names the site it asks about.
    const site = bySecret ? (c.req.query("site") ?? "").trim().toLowerCase() : ((raw && (await pulsarSiteForSession(sql, raw))) ?? "");
    const plan = await readSitePlan(sql, site);
    return c.json({ features: plan.features, allowed_plugins: plan.allowedPlugins });
  });

  // Updating (Hermes idea, 2026-12-11): the app reads this to show "Updating, carries on in a moment" on working
  // Sticks while the engine drains for an update (or this tenant is being moved). Signed-in people only; no detail.
  handles.app.get("/internal/updating", async (c) => {
    const raw = sessionTokenFrom(c.req.raw.headers);
    const signed = raw ? ((await sql(`SELECT 1 FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as unknown[]).length > 0 : false;
    if (!signed || !raw) return c.json({ error: "unauthorized" }, 401);
    const backup = claudeStatus.down;
    if (drainFlag.draining) return c.json({ updating: true, backup });
    const org = drainingOrgs.size ? await sessionOrg(sql, raw) : undefined;
    return c.json({ updating: org !== undefined && drainingOrgs.has(org), backup });
  });

  // Skill tidy-up (Hermes 1.0 idea, 2026-12-11): skills a Stick made itself go stale after 30 unused days and are
  // archived (not lost) after 90. Any use brings a stale skill back. Daily pass; members list and restore archived ones.
  const curator = new SkillCurator(sql);
  await curator.ensure();
  skillUseHooks.push((use) => void curator.used(use).catch((err) => console.error("skill curator", err)));
  const curate = () => void curator.pass().then((r) => (r.stale || r.archived) && console.log("skill curator", r)).catch((err) => console.error("skill curator", err));
  setInterval(curate, 24 * 60 * 60 * 1000).unref();
  curate();
  // Platform skills with versions (platform-skills.ts, Ray 2026-12-25): the version in use goes into the built-in list, a
  // run that reads one is noted with its version (patch 0108), and an older version can be switched back on at once.
  // All three calls are for whoever runs the platform (engine secret); owners never see versions.
  const platformSkills = new PlatformSkills(sql, BUILTIN_AGENT_SKILLS);
  await platformSkills.start();
  platformSkillHooks.push((use) => void platformSkills.used(use).catch((err) => console.error("skill version", err)));
  const skillsOperator = (header: string | undefined) => {
    const secret = engineSecretFrom(dir);
    return secret !== undefined && bearerMatches(header, secret);
  };
  handles.app.get("/internal/skills/versions", (c) => {
    if (!skillsOperator(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    return c.json({ skills: platformSkills.overview(new Date().toISOString().slice(0, 10)) });
  });
  handles.app.get("/internal/skills/made", async (c) => {
    if (!skillsOperator(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    try {
      return c.json({ work: await platformSkills.work(c.req.query("skill") ?? "", c.req.query("version") ?? "") });
    } catch (error) {
      if (error instanceof SkillVersionError) return c.json({ error: error.message }, 404);
      throw error;
    }
  });
  handles.app.post("/internal/skills/version", async (c) => {
    if (!skillsOperator(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { skill?: unknown; version?: unknown; why?: unknown };
    if (typeof body.skill !== "string" || (body.version !== null && typeof body.version !== "string")) return c.json({ error: "send skill, and version or null" }, 400);
    try {
      const version = await platformSkills.use(body.skill, body.version, typeof body.why === "string" ? body.why : "");
      console.log(JSON.stringify({ msg: "skill version switched", skill: body.skill, version }));
      return c.json({ skill: body.skill, version });
    } catch (error) {
      if (error instanceof SkillVersionError) return c.json({ error: error.message }, 404);
      throw error;
    }
  });
  const memberSpace = async (raw: string | undefined, spaceId: string) => {
    if (!raw || !spaceId) return false;
    const org = await sessionOrg(sql, raw);
    if (!org) return false;
    return ((await sql(`SELECT 1 FROM spaces WHERE id = $1 AND "organizationId" = $2 LIMIT 1`, [spaceId, org])) as unknown[]).length > 0;
  };
  handles.app.get("/internal/skills/archived", async (c) => {
    const space = c.req.query("space") ?? "";
    if (!(await memberSpace(sessionTokenFrom(c.req.raw.headers), space))) return c.json({ error: "unauthorized" }, 401);
    return c.json({ skills: await curator.listArchived(space) });
  });
  handles.app.post("/internal/skills/restore", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { id?: string; space?: string };
    if (!body.id || !(await memberSpace(sessionTokenFrom(c.req.raw.headers), body.space ?? ""))) return c.json({ error: "unauthorized" }, 401);
    return c.json({ restored: await curator.restore(body.id, body.space!) });
  });

  // Curated app catalog (Ray 11-28): hidden until the hub pushes the apps it has listed with every need satisfied.
  // No secrets travel here. Pulsar posts with the engine secret; signed-in people read the list.
  await sql(CATALOG_TABLE_SQL, []);
  handles.app.post("/internal/catalog", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    return c.json(await saveCatalog(sql, await c.req.json().catch(() => ({}))));
  });
  handles.app.get("/internal/catalog", async (c) => {
    const secret = engineSecretFrom(dir);
    const bySecret = secret !== undefined && bearerMatches(c.req.header("authorization"), secret);
    const raw = sessionTokenFrom(c.req.raw.headers);
    const signed = raw ? ((await sql(`SELECT 1 FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as unknown[]).length > 0 && !(await isGuestSession(sql, raw)) : false;
    if (!bySecret && !signed) return c.json({ error: "unauthorized" }, 401);
    return c.json(await readCatalog(sql));
  });

  // Many tenants in one engine (Ray 11-22). Pulsar's first start registers its tenant with the engine secret:
  // {tenant, site, company, public_key}. Create-only: repeating it with the same key is harmless; another tenant's name or site is refused (400) and a different key for an existing tenant is refused (409).
  handles.app.post("/internal/tenants", async (c) => {
    const s = engineSecretFrom(dir);
    if (s === undefined || !bearerMatches(c.req.header("authorization"), s)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      // A shared engine docker (Ray 2026-12-07) also needs where the tenant's Pulsar listens; checked before anything
      // is written, so a bad address leaves no half-registered tenant.
      if (body.pulsar_url !== undefined) validPulsarUrl(body.pulsar_url);
      const t = await registerTenant(sql, { tenant: body.tenant, site: body.site, company: body.company, publicKey: body.public_key });
      if (body.pulsar_url !== undefined) await setTenantPulsar(sql, t.tenant, body.pulsar_url);
      return c.json({ tenant: t.tenant, organization: t.orgId });
    } catch (error) {
      if (error instanceof TenantConflictError) return c.json({ error: error.message }, 409);
      if (error instanceof TenantError || error instanceof PulsarLinkError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  // Drain and resume for docker moves (Ray 11-22 "Go"; caller: control's move_runner). Both need the engine secret.
  // Drain answers with the current idle snapshot; the runner polls GET /internal/idle until idle before freezing.
  {
    const drain = new DrainState(sql);
    await drain.load();
    const bySecret = (h: string | undefined) => {
      const s = engineSecretFrom(dir);
      return s !== undefined && bearerMatches(h, s);
    };
    const siteDrain = new SiteDrainState(sql);
    await siteDrain.load();
    // {site}: only that tenant (many tenants, tenants.ts). {} or no body: the whole engine, as before.
    const siteOf = async (c: { req: { json: () => Promise<unknown> } }) => {
      const body = (await c.req.json().catch(() => ({}))) as { site?: unknown };
      if (body.site === undefined) return { site: undefined };
      if (typeof body.site !== "string" || !body.site) return { error: "site must be a non-empty string" as const, status: 400 as const };
      const t = knownTenant(body.site) ?? (await tenantBySite(sql, body.site));
      return t ? { site: body.site, tenant: t } : { error: "unknown site" as const, status: 404 as const };
    };
    handles.app.post("/internal/drain", async (c) => {
      if (!bySecret(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const s = await siteOf(c);
      if ("error" in s) return c.json({ error: s.error }, s.status);
      if (s.tenant) {
        await siteDrain.set(s.site, s.tenant.orgId, true);
        const inputs = await readIdleInputs(handles.prisma, new Date(), () => openStreams.value, () => liveScripts.value, s.tenant.orgId);
        return c.json({ draining: true, site: s.site, active_runs: inputs.activeRuns });
      }
      await drain.set(true);
      const inputs = await readIdleInputs(handles.prisma, new Date(), () => openStreams.value, () => liveScripts.value);
      return c.json({ draining: true, active_runs: inputs.activeRuns });
    });
    handles.app.post("/internal/resume", async (c) => {
      if (!bySecret(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      const s = await siteOf(c);
      if ("error" in s) return c.json({ error: s.error }, s.status);
      if (s.tenant) {
        await siteDrain.set(s.site, s.tenant.orgId, false);
        await loadTenants(sql); // a tenant just imported from another docker becomes known for sign-in
        return c.json({ draining: false, site: s.site });
      }
      await drain.set(false);
      await loadTenants(sql); // a tenant renamed while drained (sticks-org rename-tenant) signs in under its new site
      await scheduler.kick(); // start what was held while draining
      return c.json({ draining: false });
    });
  }

  // The weather of the morning brief (brief-weather.ts); set where the engine talks to Pulsar, further down.
  let briefWeather: BriefWeatherDeps | undefined;

  // Working hours and off duty (Ray 11-09; duty.ts). Routines skip occurrences while a Stick is off duty or
  // outside its hours (upstream routine gate, patch 0006). The Stick sets it through the built-in "duty" plugin;
  // the app reads GET /internal/duty?stick=ID to show it resting. A signed-in caller must belong to the Stick's
  // organization, so one tenant can never read or change another tenant's Stick.
  {
    const duty = new DutyStore(sql);
    await duty.ensure();
    atWork = async (botId, at) => dutyState(await duty.get(botId), at).on_duty;
    const overtimeStore = new OvertimeStore(sql);
    await overtimeStore.ensure();
    // The morning brief and the weekend (weekend-brief.ts): the owner is asked on Friday, and a no skips it. It is the one
    // thing a Stick does outside its working hours by itself.
    const weekendCards = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} });
    const weekendSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks weekend brief", fn);
    const weekendBrief = new WeekendBrief({
      query: sql,
      postAsk: (stick, text, detail, actions, task) => weekendSys(() => weekendCards.postAsk(stick, text, detail, undefined, { actions, task })),
      closeAsk: (a) => weekendSys(() => weekendCards.closeAsk(a)),
      owns: async (stick, userId) => {
        const [at] = (await sql(`SELECT "organizationId" AS org FROM spaces WHERE id = $1`, [stick.spaceId])) as Array<{ org: string }>;
        return stick.userId === userId || (at !== undefined && (await ownerName(sql, at.org, userId)) !== undefined);
      },
      reports: async (stick) => (await chiefReports?.joined(stick)) ?? false,
    });
    await weekendBrief.ensure();
    briefComes = (id, at) => weekendBrief.gate({ id }, at);
    // A chief of staff that reports to the senior one gives no morning brief of its own (weekly-briefing.ts).
    const reports = new ChiefReports({
      query: sql,
      personName: nameFor,
      gateway: async (stick, asked) => appGateway?.(stick, asked),
      isBrief: weekendBrief.isBrief,
      aboutSticks: async (user) => (isPlatformOwner(user, env) ? standsOutLine(await correctionsReport(sql, 7)) : undefined),
    });
    chiefReports = reports;
    routineGates.push(reports.gate);
    sticksRunNotes.push(reports.note);
    askAnswerHooks.push((input) => weekendBrief.answer(input));
    sticksRunNotes.push((r) => weekendBrief.note(r));
    runFinishedHooks.push((e) => weekendBrief.afterRun(e));
    const weekendLook = once(() => weekendBrief.pass().catch((error) => logger.error("weekend brief look failed", error)));
    setInterval(() => void weekendLook(), 60_000).unref();
    routineGates.push(async (routine, at) => {
      const { on_duty, state } = dutyState(await duty.get(routine.botId), at);
      return on_duty || (state === "resting" && (await weekendBrief.isBrief(routine.id)));
    });
    routineGates.push(weekendBrief.gate);
    // A routine that comes round often skips its tick while the Stick is still busy, so ticks don't pile up behind a
    // long run or after an outage (queue item 87, routine-busy-skip.ts). Pushed last: asked only when the other gates allow.
    // Each skip is logged and counted per day, Stick and routine for the reliability report (queue item 101).
    await sql(ROUTINE_SKIPS_TABLE_SQL);
    routineGates.push(
      busyGate(sql, async (skip) => {
        console.log(JSON.stringify({ msg: "routine skipped: stick busy", ...skip }));
        await recordSkip(sql, skip).catch((error) => logger.error("routine skip count failed", error));
      }),
    );
    // A Stick's routes: the engine secret, or a signed-in person who may act for this Stick (owner, admin, or the
    // person it is assigned to; stick-access.ts). Membership of the organization alone is not enough.
    const mayAct = async (c: { req: { header: (n: string) => string | undefined; raw: Request } }, stick: StickRef) => {
      const secret = engineSecretFrom(dir);
      if (secret !== undefined && bearerMatches(c.req.header("authorization"), secret)) return true;
      return mayActForStick(sql, sessionTokenFrom(c.req.raw.headers), stick);
    };
    const dutyUrl = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
    if (dutyUrl && /^https:\/\//.test(dutyUrl)) await seedBuiltinPlugin(sqlDraftRepository(sql), BUILTIN_PLUGIN.duty, dutyPluginDocument(dutyUrl));
    // Company hours (duty.ts): the chief of staff sets them through the plugin (engine secret, its own Stick must be
    // a chief of staff); a person through the app must be the business's owner or admin. Every member may read them.
    const mayKeepCompanyHours = async (c: { req: { header: (n: string) => string | undefined; raw: Request } }, stick: StickRef) => {
      const secret = engineSecretFrom(dir);
      if (secret !== undefined && bearerMatches(c.req.header("authorization"), secret)) {
        const rows = (await sql(`SELECT "spawnKey", description FROM bots WHERE id = $1`, [stick.id])) as Array<{ spawnKey: string | null; description: string | null }>;
        return rows[0] !== undefined && hiringKind(rows[0]) === "chief";
      }
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      return person !== undefined && person.org === stick.org && holdsOrgAdminRole(person.role);
    };
    const companyHoursView = async (org: string) => {
      const held = await duty.companyHours(org);
      return { hours: held?.hours ?? null, source: held?.source ?? null, overtime_minutes: await overtimeStore.limitForOrg(org) };
    };
    handles.app.get("/internal/duty", async (c) => {
      const bot = await botOf(c.req.query("stick"), c.req.query("thread"));
      if (!bot) return c.json({ error: "unknown Stick" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      const d = await duty.get(bot.id);
      return c.json({ stick: bot.id, hours: d.hours, hours_from: d.source, company_hours: (await companyHoursView(bot.org)).hours, ...dutyState(d, new Date()) });
    });
    handles.app.post("/internal/duty", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown; thread_id?: unknown; company_hours?: unknown; weekend_brief?: unknown; weather_town?: unknown };
      const bot = await botOf(body.stick_id, body.thread_id);
      if (!bot) return c.json({ error: "unknown Stick" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      try {
        if (body.company_hours !== undefined) {
          if (!(await mayKeepCompanyHours(c, bot))) return c.json({ error: "only the chief of staff or the business's owner sets the company's hours" }, 403);
          await duty.setCompanyHours(bot.org, body.company_hours === null ? null : parseHours(body.company_hours), "owner");
        }
        const choice = body.weekend_brief === undefined ? undefined : WEEKEND_CHOICES.find((x) => x === body.weekend_brief);
        if (body.weekend_brief !== undefined && !choice) throw new DutyError(`weekend_brief must be one of ${WEEKEND_CHOICES.join(", ")}`);
        const weekend = choice && (await weekendBrief.say(bot.id, choice));
        if (weekend && "error" in weekend) throw new DutyError(weekend.error);
        let weather: Awaited<ReturnType<typeof sayWeatherTown>> | undefined;
        if (body.weather_town !== undefined) {
          if (typeof body.weather_town !== "string") throw new DutyError("weather_town must be the name of a town");
          if (!(await mayKeepCompanyHours(c, bot))) return c.json({ error: "only the chief of staff or the business's owner sets the town for the weather" }, 403);
          if (!briefWeather) return c.json({ error: "The engine is still starting. Try again in a minute." }, 503);
          weather = await sayWeatherTown(briefWeather, bot.id, body.weather_town);
          if ("error" in weather) throw new DutyError(weather.error);
        }
        const state = await applyDutyChange(duty, bot.id, body, new Date());
        const d = await duty.get(bot.id);
        return c.json({ stick: bot.id, hours: d.hours, hours_from: d.source, company_hours: (await companyHoursView(bot.org)).hours, ...state, ...(weekend ? { weekend_brief: weekend } : {}), ...(weather ? { weather_town: weather } : {}) });
      } catch (error) {
        if (error instanceof DutyError) return c.json({ error: error.message }, 400);
        throw error;
      }
    });
    // Overtime (overtime.ts): one Stick's stretches for anyone who may act for it; every Stick's for the owner or an admin.
    handles.app.get("/internal/overtime", async (c) => {
      const stick = c.req.query("stick");
      const limit = Number(c.req.query("limit") ?? 50);
      if (stick) {
        const bot = await botOf(stick, undefined);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
        return c.json({ overtime: await overtimeStore.list({ botId: bot.id }, limit) });
      }
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      if (!person || !holdsOrgAdminRole(person.role)) return c.json({ error: "unauthorized" }, 401);
      return c.json({ overtime: await overtimeStore.list({ org: person.org }, limit) });
    });
    // The app's read of the business's hours, for the signed-in person's organization; POST is owner or admin only.
    handles.app.get("/internal/company/hours", async (c) => {
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      if (!person) return c.json({ error: "unauthorized" }, 401);
      return c.json(await companyHoursView(person.org));
    });
    handles.app.post("/internal/company/hours", async (c) => {
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      if (!person) return c.json({ error: "unauthorized" }, 401);
      if (!holdsOrgAdminRole(person.role)) return c.json({ error: "only the business's owner or an admin sets its hours" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { hours?: unknown; overtime_minutes?: unknown };
      if (!("hours" in body) && !("overtime_minutes" in body)) return c.json({ error: "hours (null removes them) or overtime_minutes is required" }, 400);
      try {
        if ("hours" in body) await duty.setCompanyHours(person.org, body.hours === null ? null : parseHours(body.hours), "owner");
        if ("overtime_minutes" in body) {
          const m = body.overtime_minutes;
          if (m !== null && (typeof m !== "number" || !Number.isInteger(m) || m < 0 || m > 720)) throw new DutyError("overtime_minutes must be whole minutes from 0 to 720, or null for the default");
          if (!(await overtimeStore.setLimit(person.org, m as number | null))) throw new DutyError("set the business's hours first");
        }
      } catch (error) {
        if (error instanceof DutyError) return c.json({ error: error.message }, 400);
        throw error;
      }
      return c.json(await companyHoursView(person.org));
    });

    // "Use this computer" (owner-computer.ts; Hermes idea 2026-12-11). Off by default; the desktop app allows it per
    // session and keeps it alive by asking for work. The owner (a member of the Stick's organization) allows and stops;
    // the Stick acts through the built-in plugin with the engine secret.
    {
      if (dutyUrl && /^https:\/\//.test(dutyUrl)) await seedBuiltinPlugin(sqlDraftRepository(sql), BUILTIN_PLUGIN.thisComputer, ownerComputerPluginDocument(dutyUrl));
      const personOf = async (c: { req: { raw: Request } }) => {
        const raw = sessionTokenFrom(c.req.raw.headers);
        if (!raw) return undefined;
        const rows = (await sql(`SELECT "userId" AS uid FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as Array<{ uid: string }>;
        return rows[0]?.uid;
      };
      const fail = (c: { json: (b: unknown, s: number) => Response }, e: unknown) => {
        if (e instanceof OwnerComputerError) return c.json({ error: e.message }, e.status);
        throw e;
      };
      type Body = { stick_id?: unknown; thread_id?: unknown; device?: unknown; action_id?: unknown; result?: unknown };
      handles.app.post("/internal/owner-computer/allow", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as Body;
        const bot = await botOf(body.stick_id, undefined);
        const uid = await personOf(c);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!uid || !(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
        try {
          const device = typeof body.device === "string" ? body.device : "";
          if (!device) throw new OwnerComputerError(400, "device is required");
          const [stick] = (await sql(`SELECT name, "spaceId" FROM bots WHERE id = $1`, [bot.id])) as Array<{ name: string; spaceId: string }>;
          const from = await heldSignIns.start(sessionTokenFrom(c.req.raw.headers)!, { ...bot, name: stick!.name, spaceId: stick!.spaceId }, uid);
          if ("status" in from) return c.json({ error: from.error }, from.status);
          oc.allow(bot.id, bot.org, uid, device, from.login);
          const { in_use } = oc.status(bot.id);
          return c.json({ in_use, device, user_id: uid });
        } catch (e) {
          return fail(c, e);
        }
      });
      handles.app.post("/internal/owner-computer/revoke", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as Body;
        const bot = await botOf(body.stick_id, undefined);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
        oc.end(bot.id);
        computerLook();
        return c.json(oc.status(bot.id));
      });
      handles.app.get("/internal/owner-computer", async (c) => {
        const bot = await botOf(c.req.query("stick"), undefined);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
        const { in_use, device } = oc.status(bot.id);
        return c.json({ stick: bot.id, in_use, device });
      });
      handles.app.get("/internal/owner-computer/next", async (c) => {
        const bot = await botOf(c.req.query("stick"), undefined);
        const uid = await personOf(c);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!uid || !(await mayAct(c, bot)) || oc.status(bot.id).user_id !== uid) return c.json({ error: "unauthorized" }, 401);
        try {
          return c.json({ action: (await oc.next(bot.id, c.req.query("device") ?? "", 25_000)) ?? null });
        } catch (e) {
          return fail(c, e);
        }
      });
      handles.app.post("/internal/owner-computer/result", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as Body & { stick?: unknown };
        const bot = await botOf(body.stick_id, undefined);
        const uid = await personOf(c);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!uid || oc.status(bot.id).user_id !== uid) return c.json({ error: "unauthorized" }, 401);
        try {
          oc.result(bot.id, typeof body.device === "string" ? body.device : "", String(body.action_id ?? ""), (body.result ?? {}) as never);
          return c.json({ ok: true });
        } catch (e) {
          return fail(c, e);
        }
      });
      handles.app.post("/internal/owner-computer/act", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const bot = await botOf(body.stick_id, body.thread_id);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        const secret = engineSecretFrom(dir);
        if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        try {
          const { login } = oc.status(bot.id);
          if (login) await heldSignIns.acts(bot.id, login, body.action);
          return c.json(await oc.act(bot.id, body));
        } catch (e) {
          return fail(c, e);
        }
      });
    }

    // Keep-going and the goal loop (Ray 11-11; keep-going-wiring.ts). Upstream tells us each finalized run
    // (patch 0006); a Stick with open tickets, scratchpad items or an unfinished goal is asked to continue,
    // within keep-going's caps and only while on duty.
    const kgStore = new KeepGoingStore(sql);
    await kgStore.ensure();
    await sql(GOALS_TABLE_SQL);
    const sys = <T>(fn: () => Promise<T>) => runAsSystem("sticks keep-going", fn);
    const read: SnapshotReader = {
      run: (id) => sys(() => handles.prisma.run.findUnique({ where: { id }, select: { status: true, completedAt: true, userId: true } })),
      lastMessage: (threadId) =>
        sys(() => handles.prisma.message.findFirst({ where: { threadId }, orderBy: { seq: "desc" }, select: { role: true, blocks: true, createdAt: true } })),
      tickets: (botId) =>
        sys(() => handles.prisma.ticket.findMany({ where: { assigneeBotId: botId, status: { in: ["todo", "doing", "blocked"] } }, select: { id: true, title: true, status: true }, take: 50 })),
      scratchpad: (botId) =>
        sys(() => handles.prisma.scratchpadItem.findMany({ where: { botId, status: "open" }, select: { id: true, title: true, status: true }, take: 50 })),
      helperChat: async (threadId) =>
        (await sys(() => handles.prisma.thread.findUnique({ where: { id: threadId }, select: { helperBotId: true } })))?.helperBotId != null,
    };
    // A Stick waits while its helper works (helper-wait.ts, agent queue item 809).
    const helperWait = new HelperWait(sql);
    await helperWait.ensure();
    // The day limit of a Stick that keeps working by itself (day-limit.ts, agent queue item 754): what it spent today
    // is counted, at the limit it asks its owner on a card, and a run of its own that passes it is told to stop.
    const limitCards = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} });
    const dayLimit = new DayLimit({
      query: sql,
      typedCounts,
      limitUsd: DEFAULT_POLICY.maxSpendPerDay,
      maxRounds: () => settings.get().keepGoing.maxPerDay,
      wrote: (chat, after) =>
        sys(() =>
          handles.prisma.message.findMany({
            where: { role: "user", authorUserId: chat.userId, createdAt: { gt: after }, OR: [{ threadId: chat.threadId }, { thread: { botId: chat.botId } }] },
            orderBy: { createdAt: "desc" },
            take: 10,
            select: { blocks: true, createdAt: true },
          }),
        ).then((rows) => rows.map((m) => ({ text: blocksText(m.blocks), at: m.createdAt }))),
      postAsk: (chat, words) => sys(() => limitCards.postBlocks({ id: chat.botId, spaceId: chat.spaceId, userId: chat.userId }, limitBlocks(words), LIMIT_TASK)),
      closeAsk: (a) => sys(() => limitCards.closeAsk(a)),
      start: async (chat, prompt) => {
        const e = { runId: "", outcome: "go on", spaceId: chat.spaceId, threadId: chat.threadId, botId: chat.botId };
        await learnOrg(e.spaceId);
        if (!(await queueFollowUpDurable(followUps, e, chat.userId, prompt, 0))) throw new Error("Sticks can't start work right now. Try again in a few minutes.");
      },
      env,
    });
    ownDay = async (botId, now) => {
      const s = await dayLimit.standing(botId, now, true);
      const { state } = await kgStore.get(botId);
      const max = settings.get().keepGoing.maxPerDay;
      const counts = state.day === s.today && !(s.wentOnAt && s.wentOnAt.getTime() / 1000 > state.lastContinueAt);
      return { limitUsd: DEFAULT_POLICY.maxSpendPerDay, spentUsd: s.spent, today: s.today, ...(max > 0 ? { rounds: { had: counts ? state.continuesToday : 0, max } } : {}) };
    };
    askAnswerHooks.push((input) => dayLimit.answer(input));
    // Not on a code job: a person started it and set what it may use (code-jobs.ts).
    sticksTurnSteers.push((run) => (codeJobs?.holds(run.runId) ? undefined : dayLimit.steer(run)));
    runFinishedHooks.push(dayLimit.finished);
    // Per-tenant drain (drain {site}): a follow-up for a tenant being moved is not written or started.
    const orgOfSpace = new Map<string, string>();
    const learnOrg = async (spaceId: string) => {
      if (!orgOfSpace.has(spaceId)) {
        const rows = (await sql(`SELECT "organizationId" AS org FROM spaces WHERE id = $1`, [spaceId])) as Array<{ org: string }>;
        if (rows[0]) orgOfSpace.set(spaceId, rows[0].org);
      }
    };
    const followUps: FollowUpDeps = {
      createQueuedRun: (e, userId, prompt, wakeAt) =>
        sys(() =>
          handles.prisma.$transaction(async (tx) => {
            const task = await tx.task.create({ data: { spaceId: e.spaceId, botId: e.botId, threadId: e.threadId, userId, prompt, status: "queued" } });
            const run = await tx.run.create({
              data: { spaceId: e.spaceId, botId: e.botId, threadId: e.threadId, taskId: task.id, userId, status: "queued", trigger: "follow_up", wakeAt },
            });
            // It goes on for whoever the run before it was for, and opens no more than that one did (run-from.ts).
            if (e.runId) await tx.$executeRawUnsafe(KEEP_PUSH_SQL, run.id, e.runId);
            return run.id;
          }),
        ),
      enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined),
      draining: (e) => drainFlag.draining || claudeStatus.down || drainingOrgs.has(orgOfSpace.get(e.spaceId) ?? ""),
      schedule: (fn, ms) => setTimeout(fn, ms).unref(),
      now: () => new Date(),
    };
    const queueFollowUp = (e: RunFinished, userId: string, prompt: string, delaySeconds: number) => queueFollowUpDurable(followUps, e, userId, prompt, delaySeconds);
    startInChat = async (chat, prompt) => {
      const e = { runId: chat.fromRun ?? "", outcome: "mail came", spaceId: chat.space, threadId: chat.thread, botId: chat.bot };
      await learnOrg(e.spaceId);
      return queueFollowUpDurable(followUps, e, chat.user, prompt, 0);
    };
    wakePaused = async (botId, where, reason) => {
      const e = { runId: where.runId, outcome: "credits_renewed", spaceId: where.spaceId, threadId: where.threadId, botId };
      await learnOrg(e.spaceId);
      // A Stick that wrapped up near the limit carries on from the note it left (credits-wrap-up.ts).
      const prompt = reason === "credits_wrap_up" ? WRAP_UP_RESUME
        : reason === "plan_stopped" ? "The business's plan is open again. Carry on where you stopped."
        : "Credits have renewed. Carry on where you stopped.";
      // What the person allowed on a card while there were no credits: the Stick never heard it, so it is said again.
      const allowed = await allowedNotDone(sql, botId, where.threadId);
      const queued = await queueFollowUpDurable(followUps, e, where.userId, [prompt, ...allowed.map(allowedPrompt)].join("\n\n"), 0);
      if (!queued) throw new Error("tenant is draining; the pause stays for the next renewal");
      await allowedGoOn(sql, allowed, queued);
    };
    // Teach a Stick (Chrome extension; teach-link.ts). The app asks for a link with its own session
    // (POST /internal/teach/link {stick_id}); the extension uses only that link's token.
    {
      const teachBase = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
      await ensureTeachTables(sql);
      handles.app.post("/internal/teach/link", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown };
        const bot = await botOf(body.stick_id, undefined);
        if (!bot) return c.json({ error: "unknown Stick" }, 404);
        if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
        const raw = sessionTokenFrom(c.req.raw.headers);
        const owner = raw ? ((await sql(`SELECT "userId" FROM session WHERE token = $1 LIMIT 1`, [raw])) as Array<{ userId: string }>)[0] : undefined;
        if (!owner) return c.json({ error: "sign in to make a teach link" }, 401);
        try {
          return c.json(await mintTeachLink(sql, teachBase ?? "", bot.id, owner.userId));
        } catch (error) {
          if (error instanceof TeachError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
      handles.app.get("/teach/:stick", async (c) => {
        try {
          await ownerOfTeachToken(sql, c.req.param("stick"), c.req.header("authorization"));
          const rows = (await sql(`SELECT name FROM bots WHERE id = $1`, [c.req.param("stick")])) as Array<{ name: string }>;
          return rows[0] ? c.json({ name: rows[0].name }) : c.json({ error: "unknown Stick" }, 404);
        } catch (error) {
          if (error instanceof TeachError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
      handles.app.post("/teach/:stick/lessons", async (c) => {
        const stick = c.req.param("stick");
        try {
          const userId = await ownerOfTeachToken(sql, stick, c.req.header("authorization"));
          if (Number(c.req.header("content-length") ?? 0) > MAX_LESSON_BYTES) throw new TeachError("lesson too large", 413);
          const lesson = readLesson(await c.req.json().catch(() => undefined));
          const thread = ((await sql(`SELECT id, "spaceId" FROM threads WHERE "botId" = $1 LIMIT 1`, [stick])) as Array<{ id: string; spaceId: string }>)[0];
          if (!thread) return c.json({ error: "this Stick has no chat yet" }, 404);
          const lessonId = await saveLesson(sql, stick, userId, lesson);
          const skillId = await draftTaughtSkill(sql, { spaceId: thread.spaceId, botId: stick, userId }, lesson);
          const e = { runId: "", outcome: "lesson", spaceId: thread.spaceId, threadId: thread.id, botId: stick };
          await learnOrg(e.spaceId);
          const run = await queueFollowUpDurable(followUps, e, userId, lessonPrompt(lesson, lessonId, skillId), 0);
          return c.json({ lesson_id: lessonId, skill_id: skillId, steps: lesson.steps.length, queued: run !== undefined });
        } catch (error) {
          if (error instanceof TeachError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
    }
    const keepGoing = async (e: RunFinished) => {
      await learnOrg(e.spaceId);
      return keepGoingAfterRun(
        {
          store: kgStore,
          query: sql,
          read,
          settings: () => settings.get().keepGoing,
          onDuty: async (botId, at) => dutyState(await duty.get(botId), at).on_duty,
          overtime: (ev, at) => overtimeAfterRun(duty, overtimeStore, ev, at),
          draining: (ev) => drainFlag.draining || claudeStatus.down || drainingOrgs.has(orgOfSpace.get(ev.spaceId) ?? ""),
          // Near the credit limit the Stick wraps up and waits for the renewal (credits-wrap-up.ts).
          creditsHold: (ev) => runCredits?.holding(ev.runId) ?? false,
          helper: helperWait,
          standing: (botId, at) => dayLimit.standing(botId, at),
          atDayLimit: (ev, userId, standing, title, rounds) =>
            dayLimit.stopped({ botId: ev.botId, threadId: ev.threadId, spaceId: ev.spaceId, userId }, standing, title, rounds),
          queueFollowUp,
          takenBack: async (runId) =>
            ((await sql(`SELECT 1 FROM runs WHERE id = $1 AND status = 'cancelled' AND "startedAt" IS NULL`, [runId])) as unknown[]).length > 0,
        },
        e,
      ).then((outcome) => console.log(JSON.stringify({ msg: "keep-going", bot: e.botId, run: e.runId, outcome })));
    };
    runFinishedHooks.push(keepGoing);
    // A helper that waits for an answer, or died, brings no result: its Stick is looked at from here.
    let lookingAtHelpers = false;
    const helpersLook = async () => {
      if (lookingAtHelpers) return;
      lookingAtHelpers = true;
      try {
        await helperWait.look({
          paused: async (w) => {
            await learnOrg(w.spaceId);
            return followUps.draining({ ...w, outcome: "completed" });
          },
          go: (w) => keepGoing({ ...w, outcome: "completed" }),
        });
      } catch (error) {
        logger.error("helper waits look failed", error);
      } finally {
        lookingAtHelpers = false;
      }
    };
    setInterval(() => void helpersLook(), HELPER_LOOK_EVERY_MS).unref();
    // A failed Morning brief or Personalise me run gets one more try, 12 minutes later (routine-second-try.ts).
    runFinishedHooks.push(async (e) => {
      const queued = await secondTryAfterFailure(sql, (runId, at) => handles.jobs.enqueue(routineRetryJob(runId, at)), e);
      if (queued) console.log(JSON.stringify({ msg: "routine second try", bot: e.botId, run: e.runId }));
    });
    // Number guard (number-guard.ts): a run that told its person figures nothing allowed gets one follow-up to redo them
    // with the calculator. What may allow a figure: figure-sources.ts.
    const numberGuard = async (e: RunFinishedEvent) => {
      if (e.outcome !== "completed") return;
      // A helper's result is on its way to the Stick already, so a second try in the helper's chat would reach nobody.
      // Its figures are looked at when the Stick passes them on. The same goes for an answer to another Stick.
      if (await read.helperChat(e.threadId)) return;
      const run = await sys(() => figuresOf(handles.prisma, e, (threadId) => creditsLook.toldIn(threadId)));
      if (!run || !shouldGuard(...run.asked)) return;
      // What the Stick was already asked about before the reply went out (plain-answer.ts) isn't asked a second time.
      const inReply = plainAnswer.after(e.runId, run.reply, uncalculatedNumbers(run.reply, run.sources, run.passedOn));
      const onTheWay = uncalculatedNumbers(run.onTheWay, run.sources, run.passedOn).filter((n) => !inReply.includes(n));
      const bad = [...inReply, ...onTheWay];
      if (!bad.length) return;
      const others = numbersIn(run.passedOn.map((p) => p.text).join(" "));
      await queueFollowUp(e, run.userId, numberGuardPrompt({ inReply, onTheWay, passedOn: bad.filter((n) => others.has(Number(n))) }), 0);
      await safeRecorder(sql)({ kind: "number_guard", stick: e.botId, thread: e.threadId, run: e.runId, reason: "figure", detail: { kinds: ["figure"] } });
      // A reply sent back to redo its figures is no example to learn from (run-examples.ts).
      await dropExample(sql, e.runId).catch(() => {});
    };
    runFinishedHooks.push(async (e) => {
      // First the number guard, which asks plainAnswer what the Stick was sent back for already. The hooks of a run all
      // start together, so what follows it has to stand here.
      await numberGuard(e).catch((error) => logger.error("number guard failed", error));
      const mended = plainAnswer.finished(e);
      if (mended) await corrections.mended(e, mended);
      await corrections.finished(e);
    });
    // Calculator (Ray 2026-12-04: a Stick never does maths in its head; calculator.ts). Stateless and exact; the
    // caller must still belong to the Stick's organization, like the duty plugin.
    const calcUrl = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
    if (calcUrl && /^https:\/\//.test(calcUrl)) await seedBuiltinPlugin(sqlDraftRepository(sql), BUILTIN_PLUGIN.calculator, calculatorPluginDocument(calcUrl));
    handles.app.post("/internal/calc", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown; thread_id?: unknown; expression?: unknown; places?: unknown };
      const bot = await botOf(body.stick_id, body.thread_id);
      if (!bot) return c.json({ error: "unknown Stick" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      try {
        const locale = await readLocale(sql, bot.id).catch(() => undefined);
        return c.json(calculate(body.expression, body.places, { country: locale?.country, timeZone: locale?.timeZone }));
      } catch (error) {
        if (error instanceof CalcError) return c.json({ error: error.message }, 400);
        throw error;
      }
    });
    // The B-BBEE affidavit (bbbee.ts, skill B-BBEE): level, refusals and the filled form in plain code, never signed. The
    // file goes onto the Stick's own computer, so the wording never passes through a model; the Stick attaches it.
    handles.app.post(BBBEE_PATH, async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const bot = await botOf(body.stick_id, body.thread_id);
      if (!bot) return c.json({ error: "unknown Stick" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      const version = platformSkills.active(BBBEE_SKILL);
      const rules = version.rules as BbbeeRules;
      const locale = await readLocale(sql, bot.id).catch(() => undefined);
      if (locale?.country && locale.country !== rules.country) return c.json({ error: "B-BBEE is South African law, and this business is in another country. Nothing was done." }, 400);
      try {
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg" }).format(new Date());
        const answer = workOut(readFacts(body, rules), rules, today);
        if (answer.result !== "form") return c.json(answer);
        const space = ((await sql(`SELECT "spaceId" FROM bots WHERE id = $1`, [bot.id])) as { spaceId?: string }[])[0]?.spaceId ?? "";
        const by = { spaceId: space, botId: bot.id, threadId: String(body.thread_id) };
        if (!answer.own_form) {
          await platformSkills.made(BBBEE_SKILL, version.version, by, "B-BBEE answers for a sector's own form");
          return c.json(answer);
        }
        const path = affidavitFileName(answer.fill_in["Enterprise Name"]!, today);
        const socket = (env.STICKS_SANDBOX_SOCKET ?? "").trim() || "/run/sticks/sandbox.sock";
        try {
          await sendToHelper(socket, { op: "writeBytes", stickId: bot.id, path, base64: Buffer.from(affidavitPdf(answer)).toString("base64") });
        } catch (error) {
          console.error("bbbee form", error);
          return c.json({ error: "The form could not be saved on your computer. Try again in a minute. Nothing was made." }, 503);
        }
        await platformSkills.made(BBBEE_SKILL, version.version, by, path);
        return c.json({ ...answer, file: path, next: "Attach the file with attach_file. It is not signed: the person swears it in front of a commissioner of oaths." });
      } catch (error) {
        if (error instanceof BbbeeError) return c.json({ error: `${error.message} Nothing was made.` }, 400);
        throw error;
      }
    });
    const goalUrl = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
    if (goalUrl && /^https:\/\//.test(goalUrl)) await seedBuiltinPlugin(sqlDraftRepository(sql), BUILTIN_PLUGIN.goal, goalPluginDocument(goalUrl));
    handles.app.get("/internal/goal", async (c) => {
      const bot = await botOf(undefined, c.req.query("thread"));
      if (!bot) return c.json({ error: "unknown chat" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ goal: (await readGoal(sql, String(c.req.query("thread")))) ?? null });
    });
    handles.app.post("/internal/goal", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { thread_id?: unknown; goal?: unknown };
      const bot = await botOf(undefined, body.thread_id);
      if (!bot) return c.json({ error: "unknown chat" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      try {
        return c.json(await setGoal(sql, String(body.thread_id), body.goal));
      } catch (error) {
        if (error instanceof GoalError) return c.json({ error: error.message }, 400);
        throw error;
      }
    });
    handles.app.post("/internal/goal/done", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { thread_id?: unknown; note?: unknown };
      const bot = await botOf(undefined, body.thread_id);
      if (!bot) return c.json({ error: "unknown chat" }, 404);
      if (!(await mayAct(c, bot))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ done: await completeGoal(sql, String(body.thread_id), body.note) });
    });
  }

  // Stick reactions (Ray 11-21). A Stick reacts through the built-in "reactions" plugin (needs STICKS_ENGINE_URL
  // https); the app reads GET /internal/reactions?thread=ID[&since=ISO] and buzzes on a new one while the chat is open.
  {
    // Reactions, wrong marks, feedback and handoff are per thread or per message: the engine secret, or a person who may
    // act for that message's Stick (stick-access.ts). A message or thread of another organization is refused.
    type Caller = { req: { header: (n: string) => string | undefined; raw: Request } };
    const secretCaller = (c: Caller) => {
      const secret = engineSecretFrom(dir);
      return secret !== undefined && bearerMatches(c.req.header("authorization"), secret);
    };
    const threadAllowed = async (c: Caller, thread: string) => secretCaller(c) || (await mayActOnThread(c, thread));
    const messageAllowed = async (c: Caller, messageId: unknown) => {
      if (secretCaller(c)) return true;
      if (typeof messageId !== "string" || !messageId) return true; // the route answers 400 for it
      const thread = await threadOfMessage(sql, messageId);
      return thread === undefined || (await mayActOnThread(c, thread)); // an unknown message is answered 404 by the route
    };
    // A Stick reacts with the built-in react tool (patch 0021); this route stays for the app.
    const engineUrl = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
    handles.app.post("/internal/reactions", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { message_id?: unknown; emoji?: unknown };
      if (!(await messageAllowed(c, body.message_id))) return c.json({ error: "unauthorized" }, 401);
      try {
        return c.json({ reaction: await addReaction(sql, body.message_id, body.emoji) });
      } catch (error) {
        if (error instanceof ReactionError) return c.json({ error: error.message }, error.status);
        throw error;
      }
    });
    handles.app.get("/internal/reactions", async (c) => {
      const thread = c.req.query("thread");
      if (!thread) return c.json({ error: "thread is required" }, 400);
      if (!(await threadAllowed(c, thread))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ reactions: await listReactions(sql, thread, c.req.query("since") || undefined) });
    });

    // "That was wrong" counts (calm replies step 2). The app posts POST /internal/wrong-marks {message_id} when the
    // owner taps the pill, and reads GET /internal/handoff?thread=ID; offer=true means show "Try another Stick" or
    // "Ask a person".
    handles.app.post("/internal/wrong-marks", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { message_id?: unknown };
      if (!(await messageAllowed(c, body.message_id))) return c.json({ error: "unauthorized" }, 401);
      try {
        return c.json({ handoff: await markWrong(sql, body.message_id) });
      } catch (error) {
        if (error instanceof WrongMarkError) return c.json({ error: error.message }, error.status);
        throw error;
      }
    });
    // Thumbs up/down on a Stick's reply, per Stick and language (Ray, 2026-12-06); the summary feeds the role evals.
    handles.app.post("/internal/reply-feedback", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      if (!(await messageAllowed(c, body.message_id))) return c.json({ error: "unauthorized" }, 401);
      try {
        const feedback = await rateReply(sql, body);
        // A thumbs-down drops the run's example, a thumbs-up ranks it higher (run-examples.ts).
        await voteOnExample(sql, feedback.eventId, feedback.vote).catch(() => {});
        return c.json({ feedback });
      } catch (error) {
        if (error instanceof ReplyFeedbackError) return c.json({ error: error.message }, error.status);
        throw error;
      }
    });
    // "How did Naledi do?" (job-feedback.ts): whether the card may stand under a job, the person's answer, the line and the
    // way back after a Not good, and the owner's switch for the other people in the business.
    const oldChats = () => void eraseOldChats(sql).catch((error) => logger.error("erasing the chats that were sent failed", error));
    setTimeout(oldChats, 60_000).unref();
    setInterval(oldChats, 60 * 60_000).unref();
    const feedbackPerson = async (c: Caller) => {
      const raw = sessionTokenFrom(c.req.raw.headers);
      return raw ? signedPersonOf(sql, raw) : undefined;
    };
    const jsonBody = async (c: { req: { json: () => Promise<unknown> } }) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    /** The Stick, the message and the person of a request, with the chat as that person's own app would read it. */
    const askedOf = async (c: Caller, body: Record<string, unknown>): Promise<JobAsk | undefined> => {
      const who = await feedbackPerson(c);
      const { bot: stick, message } = body;
      if (!who || typeof stick !== "string" || typeof message !== "string") return undefined;
      const at = await stickRef(sql, stick, undefined);
      if (!at || !(await mayActForStick(sql, sessionTokenFrom(c.req.raw.headers), at))) return undefined;
      const headers = new Headers(c.req.raw.headers);
      headers.set("content-type", "application/json");
      headers.delete("content-length");
      const read: ReadPage = async (before) => {
        const res = await handles.app.request("/rpc/threads/messages", { method: "POST", headers, body: JSON.stringify({ json: { botId: stick, before } }) });
        if (!res.ok) throw new Error(`reading the chat answered ${res.status}`);
        return ((await res.json()) as { json: Awaited<ReturnType<ReadPage>> }).json;
      };
      return { stick, message, person: { userId: who.userId, org: at.org }, read };
    };
    const feedbackAnswer = async (c: { json: (body: object, status?: 400 | 404 | 409) => Response }, work: () => Promise<object>) => {
      try {
        return c.json(await work());
      } catch (error) {
        if (error instanceof JobFeedbackError) return c.json({ error: error.message }, error.status);
        throw error;
      }
    };
    // Instant support (stick-help.ts): the model above the cheapest one reads the chat, because it puts the cheapest one right.
    // `help.most` tells the app the most credits that reading costs, and that there is support here at all.
    const support = (() => {
      const secret = engineSecretFrom(dir);
      const gateway = env.STICKS_GATEWAY_URL?.trim();
      const [cheapest, next] = parseAutoTiers(env.STICKS_AUTO_MODELS ?? "");
      const tier = next ?? cheapest;
      if (!secret || !gateway || !tier || env.STICKS_INSTANT_SUPPORT?.trim().toLowerCase() === "off") return undefined;
      const helpSys = <T>(fn: () => Promise<T>) => runAsSystem("instant support", fn);
      return {
        most: () => Math.ceil((mostMicros(tier, MOST_PROMPT, ANSWER_TOKENS) ?? 5 * MICROS_PER_CREDIT) / MICROS_PER_CREDIT),
        help: new StickHelp({
          query: sql,
          secret,
          tier,
          ask: async (run, who, prompt, used) =>
            chargedAsk({
              run,
              kind: "support",
              observer: runCredits?.observer({ userId: who.userId, spaceId: who.spaceId }),
              send: (t, p, maxTokens, answered) => gatewayAsk({ baseFor: (x) => gatewayUrlFor(gateway, x), headersFor: (x) => gatewayHeaders(x, readGatewayKey(dir, env)), maxTokens, timeoutMs: 60_000, answered })(t, p),
              keep: async (u) => {
                used(u);
                await helpSys(() => handles.prisma.usageRecord.create({ data: { spaceId: who.spaceId, botId: who.botId, userId: who.userId, runId: run, operationKind: "support", ...u } }));
              },
            })(tier, prompt, ANSWER_TOKENS),
          done: async (run, who) => {
            await runCredits?.finished({ runId: run, spaceId: who.spaceId, threadId: who.threadId, botId: who.botId }, true);
          },
          start: async (who, prompt) => startInChat?.({ bot: who.botId, thread: who.threadId, space: who.spaceId, user: who.userId, fromRun: who.runId || null }, prompt),
          skillText: (key, version) => platformSkills.says(key, version),
          ownerOf: async (stick, userId) => ((await sql(`SELECT 1 FROM bots WHERE id = $1 AND "userId" = $2`, [stick, userId])) as unknown[]).length > 0,
          log: (msg, error) => logger.error(msg, error),
        }),
      };
    })();
    const kindName = (kind: string) => HELP_KINDS[kind as HelpKind] ?? kind;
    handles.app.post("/internal/job-feedback/ask", async (c) => {
      const body = await jsonBody(c);
      const asked = await askedOf(c, body);
      if (!asked) return c.json({ error: "unauthorized" }, 401);
      const ask = await mayAsk(sql, asked, body.thumb === true);
      return c.json({ ask, ...(ask && support ? { help: { most: support.most() } } : {}) });
    });
    handles.app.post("/internal/job-feedback/help", async (c) => {
      const who = await feedbackPerson(c);
      if (!who) return c.json({ error: "unauthorized" }, 401);
      if (!support) return c.json({ error: "not set up here" }, 404);
      const body = await jsonBody(c);
      return feedbackAnswer(c, async () => {
        const { help, work } = await support.help.begin(who.userId, body.id, body.line);
        void work;
        return help;
      });
    });
    handles.app.get("/internal/job-feedback/help", async (c) => {
      const who = await feedbackPerson(c);
      if (!who) return c.json({ error: "unauthorized" }, 401);
      if (!support) return c.json({ error: "not set up here" }, 404);
      return feedbackAnswer(c, () => support.help.look(who.userId, c.req.query("id")));
    });
    handles.app.post("/internal/job-feedback/answer", async (c) => {
      const body = await jsonBody(c);
      const asked = await askedOf(c, body);
      if (!asked) return c.json({ error: "unauthorized" }, 401);
      const secret = engineSecretFrom(dir);
      if (!secret) return c.json({ error: "not set up here" }, 503);
      if (!ANSWERS.includes(String(body.answer))) return c.json({ error: "unknown answer" }, 400);
      const answer = body.answer as Answer;
      return feedbackAnswer(c, async () => {
        const done = await answerJob(sql, secret, asked, answer);
        // It counts as the thumb on that answer, also for what the Stick learns from (run-examples.ts).
        const event = answer === "good" || answer === "not_good" ? await answerOf(sql, asked.message) : undefined;
        if (event) await voteOnExample(sql, event.eventId, answer === "good" ? 1 : -1).catch(() => {});
        return done;
      });
    });
    handles.app.post("/internal/job-feedback/line", async (c) => {
      const who = await feedbackPerson(c);
      const secret = engineSecretFrom(dir);
      if (!who || !secret) return c.json({ error: "unauthorized" }, 401);
      const body = await jsonBody(c);
      return feedbackAnswer(c, () => addLine(sql, secret, who.userId, body.id, body.line).then(() => ({ ok: true })));
    });
    handles.app.post("/internal/job-feedback/take-back", async (c) => {
      const who = await feedbackPerson(c);
      if (!who) return c.json({ error: "unauthorized" }, 401);
      const body = await jsonBody(c);
      return feedbackAnswer(c, () => takeBack(sql, who.userId, body.id).then(() => ({ ok: true })));
    });
    // The switch is an owner's alone; for anybody else there is none.
    handles.app.get("/internal/job-feedback/staff", async (c) => {
      const who = await feedbackPerson(c);
      if (!who) return c.json({ error: "unauthorized" }, 401);
      const at = await staffSwitch(sql, who);
      return c.json({ available: at !== undefined, on: at?.on === true });
    });
    handles.app.post("/internal/job-feedback/staff", async (c) => {
      const who = await feedbackPerson(c);
      if (!who) return c.json({ error: "unauthorized" }, 401);
      const { on } = await jsonBody(c);
      if (typeof on !== "boolean") return c.json({ error: "on must be true or false" }, 400);
      const at = await staffSwitch(sql, who, on);
      return at ? c.json({ available: true, on: at.on }) : c.json({ error: "owner_only" }, 403);
    });
    // What came in, for the platform's owner on the Errors page. Engine secret only: Pulsar (stick_feedback.py) looks who asks.
    handles.app.get("/internal/job-feedback/board", async (c) => {
      const secret = engineSecretFrom(dir);
      if (!secret || !secretCaller(c)) return c.json({ error: "unauthorized" }, 401);
      return c.json(await feedbackBoard(sql, secret, Math.min(daysFrom(c.req.query("days")), 30), new Date(), kindName));
    });
    handles.app.post("/internal/job-feedback/open", async (c) => {
      const secret = engineSecretFrom(dir);
      if (!secret || !secretCaller(c)) return c.json({ error: "unauthorized" }, 401);
      const body = await jsonBody(c);
      if (typeof body.by !== "string" || !body.by) return c.json({ error: "by is required" }, 400);
      const chat = await openChat(sql, secret, body.id, body.by, new Date(), kindName);
      return chat ? c.json({ chat }) : c.json({ error: "not there any more" }, 404);
    });
    // The engine secret sees every organization (the role evals); a signed-in person sees their own organization's Sticks.
    handles.app.get("/internal/reply-feedback/summary", async (c) => {
      if (secretCaller(c)) return c.json({ feedback: await feedbackSummary(sql) });
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      if (!person) return c.json({ error: "unauthorized" }, 401);
      return c.json({ feedback: await feedbackSummary(sql, person.org) });
    });
    // Failed runs as role eval sets (run-examples.ts), for the live role evals on the server only: they hold the
    // person's request, so only the engine secret reads them. ?days=30&limit=200&role=Accounts%20User
    handles.app.get("/internal/harness/eval-cases", async (c) => {
      if (!secretCaller(c)) return c.json({ error: "unauthorized" }, 401);
      const days = Number(c.req.query("days") ?? 30);
      const limit = Number(c.req.query("limit") ?? 200);
      const role = c.req.query("role") || undefined;
      return c.json({ sets: await learnedEvalSets(examples, { days: Number.isFinite(days) ? days : 30, limit: Number.isFinite(limit) ? limit : 200, role }) });
    });
    handles.app.get("/internal/handoff", async (c) => {
      const thread = c.req.query("thread");
      if (!thread) return c.json({ error: "thread is required" }, 400);
      if (!(await threadAllowed(c, thread))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ handoff: await handoff(sql, thread) });
    });

    // Record cards (Ray 11-21). The Stick asks with the engine secret (built-in "record-confirm" plugin); the app
    // lists GET /internal/record-requests?thread=ID[&since=ISO] and answers POST /internal/record-requests/answer
    // {requestId, decision} as the signed-in person. An allow starts the Stick again; answering twice is a no-op.
    await sql(RECORD_REQUESTS_TABLE_SQL, []);
    await sql(RECORD_REQUESTS_STICK_SQL, []);
    if (engineUrl && /^https:\/\//.test(engineUrl)) await seedBuiltinPlugin(sqlDraftRepository(sql), BUILTIN_PLUGIN.recordConfirm, recordConfirmPluginDocument(engineUrl));
    const sessionUser = async (c: { req: { raw: Request } }) => {
      const raw = sessionTokenFrom(c.req.raw.headers);
      if (!raw) return undefined;
      const rows = (await sql(`SELECT "userId" FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, new Date()])) as Array<{ userId: string }>;
      if (!rows[0] || (await isGuestSession(sql, raw))) return undefined;
      return rows[0].userId;
    };
    // A private chat (private-stick.ts): GET /internal/private-sticks -> {chats: [{id, space, started, ends}], hours}, POST
    // /internal/private-sticks {space?} starts one or answers the one that is there, POST /internal/private-sticks/end {space}.
    // Only for the signed-in person, and only their own. An app shows it where GET answers.
    const privateAnswer = async (c: { req: { raw: Request } }, answer: (user: string, body: Record<string, unknown>) => Promise<unknown>) => {
      const user = await sessionUser(c);
      if (user === undefined) return Response.json({ error: "unauthorized" }, { status: 401 });
      const body: unknown = c.req.raw.method === "POST" ? await c.req.raw.json().catch(() => undefined) : {};
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "bad request" }, { status: 400 });
      try {
        return Response.json(await answer(user, body as Record<string, unknown>));
      } catch (e) {
        if (e instanceof PrivateChatRefused) return Response.json({ error: e.message }, { status: e.status });
        throw e;
      }
    };
    const spaceIn = (body: Record<string, unknown>) => (typeof body.space === "string" && body.space ? body.space : undefined);
    handles.app.get("/internal/private-sticks", (c) => privateAnswer(c, async (user) => ({ chats: await privateChats.list(user), hours: PRIVATE_HOURS })));
    handles.app.post("/internal/private-sticks", (c) => privateAnswer(c, async (user, body) => ({ chat: await privateChats.start(user, spaceIn(body)) })));
    handles.app.post("/internal/private-sticks/end", (c) =>
      privateAnswer(c, async (user, body) => {
        const { ended, deleted } = await privateChats.end(user, spaceIn(body) ?? "");
        // Closed already; the rest goes behind the answer, and by the clock when it fails (it is logged there).
        void deleted.catch(() => {});
        return { ended };
      }),
    );
    // Credits for the app (Ray, 2026-11-30): GET /internal/credits -> {state: "ok" | "out" | "back"} for the signed-in
    // person, and POST /internal/credits/ack when they tap Continue after credits came back. See pulsar-credits.ts.
    const orgOfSession = async (c: { req: { raw: Request } }) => {
      const user = await sessionUser(c);
      if (user === undefined) return undefined;
      const rows = (await sql(`SELECT "organizationId" AS org FROM member WHERE "userId" = $1 ORDER BY "createdAt" ASC LIMIT 1`, [user])) as Array<{ org: string }>;
      return rows[0]?.org;
    };
    // Paying is the owner's (Ray, 2026-12-08: "owner is the payer"): checkout, top_up, saved cards, pay_card and
    // remove_card answer 403 owner_only for anyone else in the organization.
    const ownerOrgOfSession = async (c: { req: { raw: Request } }) => {
      const user = await sessionUser(c);
      if (user === undefined) return { user: undefined, org: undefined, owner: false };
      const rows = (await sql(`SELECT "organizationId" AS org, role FROM member WHERE "userId" = $1 ORDER BY "createdAt" ASC LIMIT 1`, [user])) as Array<{ org: string; role: string | null }>;
      return { user, org: rows[0]?.org, owner: String(rows[0]?.role ?? "").split(",").map((r) => r.trim()).includes("owner") };
    };
    // Credits calls for the signed-in person's tenant (its own Pulsar on a shared engine, else the bundled socket).
    const creditsTransport = (org: string | undefined): CreditsTransport | undefined =>
      meterRuns ? (orgCreditsTransport(sql, creditsSecret!, org, pulsarSocket)) : undefined;
    // `owner`: only the owner may buy credits, so the app offers a top-up to nobody else.
    handles.app.get("/internal/credits", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json({ ...(await creditsView(sql, creditsTransport(org), org)), owner });
    });
    handles.app.post("/internal/credits/ack", async (c) => {
      const org = await orgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json({ cleared: await acknowledgeCreditsBack(sql, org) });
    });
    // The website's home (Ray 2026-12-22): GET /internal/home[?tz=Africa/Johannesburg&since=2026-12-18] -> the questions
    // that wait for the signed-in person, credits per day and open tasks. `since` is for the platform's owner. See home.ts.
    handles.app.get("/internal/home", async (c) => {
      const user = await sessionUser(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      const rows = (await sql(
        `SELECT m."organizationId" AS org, m.role, t.platform, t.legacy, t.user_prefix AS "userPrefix" FROM member m
           LEFT JOIN sticks_tenants t ON t.org_id = m."organizationId" WHERE m."userId" = $1 ORDER BY m."createdAt" ASC LIMIT 1`,
        [user],
      )) as Array<{ org: string; role: string | null; platform: boolean | null; legacy: boolean | null; userPrefix: string | null }>;
      if (!rows[0]) return c.json({ error: "unauthorized" }, 401);
      const { org, role, platform, legacy, userPrefix } = rows[0];
      const at = { platform: platform === true, legacy: legacy === true, userPrefix: userPrefix ?? "" };
      const view = await homeView(
        { prisma: handles.prisma, query: sql, metered: meterRuns, asSystem: (fn) => runAsSystem("sticks home", fn) },
        { userId: user, org, role, platform: ownsPlatform(at, user) },
        { zone: c.req.query("tz"), since: c.req.query("since") },
      );
      const elsewhere = await elsewhereWords(sql, c.req.raw.headers);
      return c.json(elsewhere ? { ...view, answer_elsewhere: elsewhere } : view);
    });
    /** Upstream's own threads.answer, as the person who asks. */
    const answerAs = (c: { req: { header: (name: string) => string | undefined } }) => async (space: string, input: unknown): Promise<Response> => {
      // The app's own origin: the website calls from its server, which sends none, and upstream refuses a call without.
      const headers = new Headers({ "content-type": "application/json", origin: "rakazo://", "x-rakazo-space-id": space });
      for (const name of ["authorization", "cookie", "origin"]) {
        const value = c.req.header(name);
        if (value) headers.set(name, value);
      }
      return handles.app.request("/rpc/threads/answer", { method: "POST", headers, body: JSON.stringify({ json: input }) });
    };
    // The page where they answer (waiting.ts): GET /internal/waiting -> every open question in full, and
    // POST /internal/waiting/answer {message, option | text, changed?: {subject?, body}} -> upstream's own threads.answer, as the person.
    handles.app.get("/internal/waiting", async (c) => {
      const user = await sessionUser(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json(await runAsSystem("sticks waiting", () => waitingCards(handles.prisma, user)));
    });
    handles.app.post("/internal/waiting/answer", async (c) => {
      const user = await sessionUser(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      const given = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      const rows = await runAsSystem("sticks waiting", () => waitingRows(handles.prisma, user));
      const out = await answerWaiting(rows, given, answerAs(c));
      return c.json(out.body, out.status);
    });
    // What the phone's notifications may do with each question, and today's morning brief (phone-notes.ts, Ray 2026-12-25):
    // GET /internal/phone-notes[?since=<start of the person's day>], and POST {message, yes, seal} for a tap on one.
    handles.app.get("/internal/phone-notes", async (c) => {
      const user = await sessionUser(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      const dayAgo = Date.now() - 24 * 3_600_000;
      const since = new Date(Math.max(Date.parse(c.req.query("since") ?? "") || dayAgo, dayAgo));
      return c.json(await phoneNotes({ prisma: handles.prisma, query: sql, asSystem: (fn) => runAsSystem("sticks phone notes", fn), reports: async (stick) => (await chiefReports?.joined(stick)) ?? false }, user, since));
    });
    handles.app.post("/internal/phone-notes", async (c) => {
      const user = await sessionUser(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      const given = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      const out = await answerFromPhone(await runAsSystem("sticks phone notes", () => waitingRows(handles.prisma, user)), given, answerAs(c));
      return c.json(out.body, out.status);
    });
    // The owner's own minutes for an invoice, a quote and an email, and the emails the Sticks sent, for "Hours saved" on the
    // app's report (own-times.ts, Ray 2026-12-25). Everybody in the business reads them; only the owner sets them.
    handles.app.get("/internal/own-times", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json({ ...(await ownTimes(sql, org, c.req.query("until"), c.req.query("tz"))), may_set: owner });
    });
    handles.app.post("/internal/own-times", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const times = readTimes(await c.req.json().catch(() => null));
      if (!times) return c.json({ error: "invoice, quote and email must each be whole minutes, 480 at most" }, 400);
      await saveTimes(sql, org, user, times);
      return c.json({ times });
    });
    // Storage for the app (Ray, 2026-12-06): GET /internal/storage -> used bytes (photos and files) against the
    // plan quota from Pulsar, with state "warn" at the plan's warn percent. See storage.ts.
    handles.app.get("/internal/storage", async (c) => {
      const org = await orgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      const t: StorageTransport | undefined =
        meterRuns ? { call: (path, body) => creditsTransport(org)!.call(path as never, body) } : undefined;
      return c.json(await storageView(sql, org, t));
    });
    // GET /internal/storage/items?kind=photos|files[&limit=N]: largest first, for Manage storage. Deleting is
    // upstream's artifacts.remove.
    // GET /internal/company: the signed-in person's company name, from their tenant's Pulsar (company-name.ts).
    handles.app.get("/internal/company", async (c) => {
      const org = await orgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json({ name: creditsSecret ? await companyName(sql, org, creditsSecret) : "" });
    });
    handles.app.get("/internal/storage/items", async (c) => {
      const org = await orgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      const kind = c.req.query("kind");
      if (kind !== "photos" && kind !== "files") return c.json({ error: "kind must be photos or files" }, 400);
      return c.json({ items: await storageItems(sql, org, kind, Number(c.req.query("limit") ?? 200)) });
    });
    // Operator mode for the owner's app (Ray yes to the render, 2026-12-10): GET /internal/operator/mine says whether
    // the plan allows it, which Stick is operator and its shareholders; POST {bot_id or null, shareholders} sets it.
    // Owner only, like paying. The tenant comes from the organization (sticks_tenants.org_id).
    const operatorTenant = async (org: string | undefined) => {
      if (!org) return undefined;
      const rows = (await sql(`SELECT site, space_id FROM sticks_tenants WHERE org_id = $1`, [org]).catch(() => [])) as Array<{ site: string; space_id: string }>;
      return rows[0];
    };
    // POST /internal/plan-suggestions {open, known}: suggested answers for "Set up this business" (plan-suggestions.ts).
    // Owner only: they come from what the owner wrote, and only the owner sees the questions.
    const suggestTier = (() => {
      try {
        return parseAutoTiers(env.STICKS_AUTO_MODELS ?? "")[0];
      } catch {
        return undefined;
      }
    })();
    const suggestGateway = env.STICKS_GATEWAY_URL?.trim();
    handles.app.post("/internal/plan-suggestions", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      if (!suggestTier || !suggestGateway) return c.json({ error: "not set up" }, 404);
      const ask = gatewayAsk({
        baseFor: (p) => gatewayUrlFor(suggestGateway, p),
        headersFor: (p) => gatewayHeaders(p, readGatewayKey(dir, env)),
        maxTokens: SUGGESTION_TOKENS,
        timeoutMs: 45_000,
        answered: countUncharged(sql, "plan_suggestions"),
      });
      try {
        return c.json({ suggestions: await suggestPlanAnswers({ query: sql, words: prismaWords(handles.prisma, (fn) => runAsSystem("plan suggestions", fn)), tier: suggestTier, ask }, { org, user }, await c.req.json().catch(() => ({}))) });
      } catch (error) {
        if (error instanceof TooManySuggestions) return c.json({ error: "enough for now" }, 429);
        logger.warn("no suggestions for a plan", { org, error: String(error) });
        return c.json({ error: "no answer" }, 502);
      }
    });
    // GET /internal/asks: every question and offer that waits for the signed-in person, for the app's Asks page (asks.ts).
    handles.app.get("/internal/asks", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      const offersOf = owner ? (await operatorTenant(org))?.space_id : undefined;
      return c.json(await openAsks({ prisma: handles.prisma, query: sql, label: pluginLabel, asSystem: (fn) => runAsSystem("sticks asks", fn) }, { userId: user, offersOf }));
    });
    // GET /internal/stick-looks: v1 or v2 for each Stick the signed-in person sees, and its good jobs so far (stick-v2.ts).
    handles.app.get("/internal/stick-looks", async (c) => {
      const { user } = await ownerOrgOfSession(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json(await stickLooks(sql, user));
    });
    // POST /internal/stick-looks/seen {id}: the app has played the whole change to v2 in front of this owner (stick-v2.ts).
    handles.app.post("/internal/stick-looks/seen", async (c) => {
      const { user } = await ownerOrgOfSession(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      const { id } = (await c.req.json().catch(() => ({}))) as { id?: unknown };
      if (typeof id !== "string" || !id) return c.json({ error: "id is needed" }, 400);
      return c.json({ v2: await seenV2Change(sql, user, id) });
    });
    // GET /internal/last-results: what each Stick the signed-in person sees finished last, for the app's home (last-results.ts).
    handles.app.get("/internal/last-results", async (c) => {
      const { user } = await ownerOrgOfSession(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json({ results: await lastResults(sql, user) });
    });
    // The approval rules' plain words for the app's list (queue item 759): {rules: [{kind, value}]} -> {words}, in order.
    handles.app.post("/internal/approval-rules/words", async (c) => {
      if ((await sessionUser(c)) === undefined) return c.json({ error: "unauthorized" }, 401);
      const body = (await c.req.json().catch(() => ({}))) as { rules?: unknown };
      return c.json({ words: await wordsForRules(body?.rules) });
    });
    // What each board sitting cost, in credits (Ray 2026-12-12), for the Usage page. Owner or member of the space.
    // Instruction offers (instruction-offers.ts, Ray 2026-12-12): the open card for one Stick, and the owner's answer.
    const offerSpaceOk = async (org: string | undefined, botId: string) => {
      const t = await operatorTenant(org);
      if (!t) return false;
      return ((await sql(`SELECT 1 FROM bots WHERE id = $1 AND "spaceId" = $2`, [botId, t.space_id])) as unknown[]).length > 0;
    };
    handles.app.get("/internal/instruction-offers", async (c) => {
      const { org } = await ownerOrgOfSession(c);
      const bot = c.req.query("bot") ?? "";
      if (org === undefined || !bot || !(await offerSpaceOk(org, bot))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ offer: await openOffer(sql, bot) });
    });
    handles.app.post("/internal/instruction-offers/answer", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; decision?: unknown };
      const bot = typeof body.id === "string" ? await offerBot(sql, body.id) : null;
      if (!bot || !(await offerSpaceOk(org, bot))) return c.json({ error: "not found" }, 404);
      try {
        return c.json(await answerOffer(sql, body.id as string, body.decision));
      } catch (error) {
        return c.json({ error: (error as Error).message }, 400);
      }
    });
    // Regular work a Stick offers when the owner connects an app (routine-offers.ts, queue item 298): the open card for
    // one Stick, and the owner's answer. {decision: "start", jobs: [positions]} makes the routines; "not_now" drops it.
    // Both are for the owner whose app it is about (queue item 827).
    handles.app.get("/internal/routine-offers", async (c) => {
      const { user, org } = await ownerOrgOfSession(c);
      const bot = c.req.query("bot") ?? "";
      if (org === undefined || !bot || !(await offerSpaceOk(org, bot))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ offer: await openRoutineOffer(sql, bot, user, pluginLabel) });
    });
    handles.app.post("/internal/routine-offers/answer", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; decision?: unknown; jobs?: unknown };
      const bot = typeof body.id === "string" ? await routineOfferBot(sql, body.id, user) : null;
      if (!bot || !(await offerSpaceOk(org, bot))) return c.json({ error: "not found" }, 404);
      try {
        return c.json(await answerRoutineOffer(sql, body.id as string, body, pluginLabel, wakeRoutine));
      } catch (error) {
        return c.json({ error: (error as Error).message }, 400);
      }
    });
    // Noticed for you (noticed.ts, Ray 2026-12-11): open items for the space, and the owner's answer.
    handles.app.get("/internal/noticed", async (c) => {
      const { org } = await ownerOrgOfSession(c);
      const t = org === undefined ? null : await operatorTenant(org);
      if (!t) return c.json({ error: "unauthorized" }, 401);
      return c.json({ items: await listNoticed(sql, t.space_id) });
    });
    handles.app.post("/internal/noticed/answer", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; decision?: unknown };
      const bot = typeof body.id === "string" ? await noticedBot(sql, body.id) : null;
      if (!bot || !(await offerSpaceOk(org, bot))) return c.json({ error: "not found" }, 404);
      try {
        return c.json(await answerNoticed(sql, body.id as string, body.decision));
      } catch (error) {
        return c.json({ error: (error as Error).message }, 400);
      }
    });
    // GET /internal/usage/cycle: what the signed-in person used since this credit cycle began (cycle-usage.ts), for
    // the profile card under their name. Any signed-in member, owner or not, like usage/summary.
    handles.app.get("/internal/usage/cycle", async (c) => {
      const { user, org } = await ownerOrgOfSession(c);
      if (user === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json(await cycleUsage(sql, user, org));
    });
    handles.app.get("/internal/usage/kinds", async (c) => {
      const { org } = await ownerOrgOfSession(c);
      const t = org === undefined ? null : await operatorTenant(org);
      if (!t) return c.json({ error: "unauthorized" }, 401);
      const kind = c.req.query("kind") as WorkKind;
      if (!WORK_KINDS.includes(kind)) return c.json({ error: "kind must be one of " + WORK_KINDS.join(", ") }, 400);
      const range = c.req.query("range") ?? "30d";
      const days = ({ today: 1, "7d": 7, "30d": 30, all: 3650 } as Record<string, number>)[range] ?? 30;
      const bot = c.req.query("bot") || undefined;
      return c.json(await usageByKind(sql, t.space_id, kind, new Date(Date.now() - days * 86_400_000), range, bot));
    });
    handles.app.get("/internal/meetings/costs", async (c) => {
      const { org } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      const t = await operatorTenant(org);
      if (!t) return c.json({ meetings: [] });
      const days = Math.min(Math.max(Number(c.req.query("days") ?? 30) || 30, 1), 365);
      return c.json({ meetings: await meetingCosts(sql, t.space_id, days) });
    });
    handles.app.get("/internal/operator/mine", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      const t = await operatorTenant(org);
      if (!t) return c.json({ allowed: false, owner, bot_id: null, shareholders: [] });
      const op = await readOperator(sql, t.space_id);
      return c.json({ allowed: (await operatorAllowed(sql, t.site)), owner, bot_id: op?.botId ?? null, shareholders: op?.shareholders ?? [] });
    });
    handles.app.post("/internal/operator/mine", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const t = await operatorTenant(org);
      if (!t) return c.json({ error: "unknown workspace" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const botId = typeof body.bot_id === "string" ? body.bot_id : null;
      if (botId) {
        const own = (await sql(`SELECT 1 FROM bots WHERE id = $1 AND "spaceId" = $2 AND "archivedAt" IS NULL`, [botId, t.space_id])) as unknown[];
        if (!own.length) return c.json({ error: "no such Stick in this workspace" }, 404);
        if (!(await operatorAllowed(sql, t.site))) return c.json({ error: NOT_IN_PLAN }, 403);
      }
      try {
        await saveOperator(sql, t.space_id, botId, body.shareholders);
      } catch (error) {
        if (error instanceof OperatorError) return c.json({ error: error.message }, 400);
        throw error;
      }
      return c.json({ changed: await syncBriefAudience(sql) });
    });
    // Approval limits (Ray 2026-12-11; approval-limits.ts): GET /internal/limits/mine reads the space's limits,
    // POST {limits} sets them. Owner only, like the operator. The tenant comes from the organization.
    handles.app.get("/internal/limits/mine", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      const t = await operatorTenant(org);
      return c.json({ owner, limits: t ? await readLimits(sql, t.space_id) : {} });
    });
    handles.app.post("/internal/limits/mine", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const t = await operatorTenant(org);
      if (!t) return c.json({ error: "unknown workspace" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        return c.json({ limits: await saveLimits(sql, t.space_id, body.limits) });
      } catch (error) {
        if (error instanceof LimitsError) return c.json({ error: error.message }, 400);
        throw error;
      }
    });
    // Assign a Stick to a person (Ray 2026-12-06; assigned-people.ts): GET /internal/assignments/mine lists the
    // workspace's assignments and whether the plan allows it; POST {bot_id, person, person_name, kind, credit_cap} assigns,
    // {bot_id, clear: true} unassigns. Owner only. The screens wait on Ray's yes to the render.
    handles.app.get("/internal/assignments/mine", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const t = await operatorTenant(org);
      if (!t) return c.json({ allowed: false, assignments: [] });
      return c.json({ allowed: (await readSitePlan(sql, t.site)).features.assign_people, assignments: await listAssignments(sql, t.space_id) });
    });
    // GET /internal/assignments/overview: the owner's "Assigned Sticks" view (assigned-credits.ts assignedOverview).
    handles.app.get("/internal/assignments/overview", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const t = await operatorTenant(org);
      if (!t) return c.json({ since: null, sticks: [] });
      const work: WorkShareTransport | undefined =
        meterRuns ? { call: (path, body) => creditsTransport(org)!.call(path as never, body) as never } : undefined;
      return c.json({ sticks: await assignedOverview(sql, t.space_id, work) });
    });
    handles.app.post("/internal/assignments/mine", async (c) => {
      const { org, owner } = await ownerOrgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ error: "owner_only" }, 403);
      const t = await operatorTenant(org);
      if (!t) return c.json({ error: "unknown workspace" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const botId = typeof body.bot_id === "string" ? body.bot_id : "";
      const own = (await sql(`SELECT 1 FROM bots WHERE id = $1 AND "spaceId" = $2 AND "archivedAt" IS NULL`, [botId, t.space_id])) as unknown[];
      if (!own.length) return c.json({ error: "no such Stick in this workspace" }, 404);
      if (body.clear === true) {
        await clearAssignment(sql, botId);
        return c.json({ ok: true });
      }
      if (!(await readSitePlan(sql, t.site)).features.assign_people) return c.json({ error: NOT_IN_PLAN }, 403);
      try {
        return c.json({ assignment: await saveAssignment(sql, t.space_id, botId, body) });
      } catch (error) {
        if (error instanceof AssignError) return c.json({ error: error.message }, 400);
        throw error;
      }
    });
    // Top-up packs (Ray, 2026-12-01): GET /internal/credits/packs lists them, POST /internal/credits/top_up
    // {product_id, purchase_token} adds a pack bought through Google Play. See topUp() in pulsar-credits.ts.
    handles.app.get("/internal/credits/packs", async (c) => {
      const org = await orgOfSession(c);
      if (org === undefined) return c.json({ error: "unauthorized" }, 401);
      return c.json({ packs: await topUpPacks(creditsTransport(org)) });
    });
    // A web purchase (PayFast through the hub): {product_id} -> {order, checkout: {url, fields}}; then top_up with
    // purchase_token = order once PayFast sends the browser back.
    handles.app.post("/internal/credits/checkout", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ ok: false, reason: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { product_id?: unknown; save_card?: unknown };
      const r = await webCheckout(creditsTransport(org), String(body.product_id ?? ""), body.save_card === true);
      return c.json(r, r.ok ? 200 : r.reason === "bad_request" ? 400 : 402);
    });
    // Saved cards (Ray, 2026-12-04: the hub keeps the card tokens; only handles reach here). GET /internal/credits/cards
    // lists them; POST /internal/credits/pay_card {product_id, card, key} buys a pack with one (key: one per tap);
    // POST /internal/credits/remove_card {card} forgets one.
    handles.app.get("/internal/credits/cards", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ ok: false, reason: "owner_only" }, 403);
      return c.json({ cards: await savedCards(creditsTransport(org)) });
    });
    handles.app.post("/internal/credits/pay_card", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ ok: false, reason: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { product_id?: unknown; card?: unknown; key?: unknown };
      const r = await payWithCard(creditsTransport(org), String(body.product_id ?? ""), String(body.card ?? ""), String(body.key ?? ""), user);
      return c.json(r, r.ok ? 200 : r.reason === "bad_request" ? 400 : r.reason === "pending" ? 202 : 402);
    });
    handles.app.post("/internal/credits/remove_card", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ ok: false, reason: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { card?: unknown };
      const r = await removeCard(creditsTransport(org), String(body.card ?? ""));
      return c.json(r, r.ok ? 200 : r.reason === "bad_request" ? 400 : 402);
    });
    handles.app.post("/internal/credits/top_up", async (c) => {
      const { user, org, owner } = await ownerOrgOfSession(c);
      if (user === undefined || org === undefined) return c.json({ error: "unauthorized" }, 401);
      if (!owner) return c.json({ ok: false, reason: "owner_only" }, 403);
      const body = (await c.req.json().catch(() => ({}))) as { product_id?: unknown; purchase_token?: unknown };
      const r = await topUp(creditsTransport(org), String(body.product_id ?? ""), String(body.purchase_token ?? ""), user);
      return c.json(r, r.ok ? 200 : r.reason === "bad_request" ? 400 : 402);
    });
    // Record content (customer names, totals) is for the engine secret or the people who may act for the request's
    // Stick: its organization's owner or admin, or the person it is assigned to. Never a guest, never another tenant.
    const recordAllowed = async (c: { req: { header: (n: string) => string | undefined; raw: Request } }, threadId: string) => {
      const secret = engineSecretFrom(dir);
      if (secret !== undefined && bearerMatches(c.req.header("authorization"), secret)) return true;
      const raw = sessionTokenFrom(c.req.raw.headers);
      if (!raw || (await isGuestSession(sql, raw))) return false;
      return mayActOnThread(c, threadId);
    };
    const recordError = (error: unknown) => {
      if (error instanceof RecordRequestError) return { body: { error: error.message }, status: error.status };
      throw error;
    };
    handles.app.post("/internal/record-requests/answer", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { requestId?: unknown; decision?: unknown };
      try {
        if (typeof body.requestId !== "string" || !body.requestId) throw new RecordRequestError("requestId is required", 400);
        const asked = await getRecordRequest(sql, body.requestId);
        const user = await sessionUser(c);
        if (!user || !(await mayActOnThread(c, asked.threadId))) return c.json({ error: "unauthorized" }, 401);
        return c.json({ ok: true, request: await answerAndGoOn(sql, async (chat, prompt) => startInChat?.(chat, prompt), body.requestId, body.decision, user) });
      } catch (error) {
        const e = recordError(error);
        return c.json(e.body, e.status);
      }
    });
    handles.app.post("/internal/record-requests", async (c) => {
      const secret = engineSecretFrom(dir);
      if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
      try {
        return c.json({ request: await createRecordRequest(sql, (await c.req.json().catch(() => ({}))) as Record<string, unknown>), next: RECORD_CARD_TELL });
      } catch (error) {
        const e = recordError(error);
        return c.json(e.body, e.status);
      }
    });
    handles.app.get("/internal/record-requests/:requestId", async (c) => {
      try {
        const found = await getRecordRequest(sql, c.req.param("requestId"));
        if (!(await recordAllowed(c, found.threadId))) return c.json({ error: "unauthorized" }, 401);
        return c.json({ request: found });
      } catch (error) {
        const e = recordError(error);
        return c.json(e.body, e.status);
      }
    });
    handles.app.get("/internal/record-requests", async (c) => {
      const thread = c.req.query("thread");
      if (!thread) return c.json({ error: "thread is required" }, 400);
      const since = c.req.query("since");
      if (since && Number.isNaN(Date.parse(since))) return c.json({ error: "since must be a date" }, 400);
      if (!(await recordAllowed(c, thread))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ requests: await listRecordRequests(sql, thread, c.req.query("since") || undefined) });
    });
  }

  // Speech for voice chat in the app (voice calls plan, piece 1). GET /internal/voice/setup (signed in) returns the
  // base URL and proxy token to save as the Space's OpenAI-compatible voice server; /internal/voice/v1/* forwards
  // to the gateway with the gateway key and charges credits. Needs STICKS_ENGINE_URL https and STICKS_GATEWAY_URL.
  {
    const engineUrl = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
    const gatewayUrl = env.STICKS_GATEWAY_URL?.trim();
    const secret = engineSecretFrom(dir);
    if (engineUrl && /^https:\/\//.test(engineUrl) && gatewayUrl && secret) {
      // The proxy token names this person and their organization, and lasts VOICE_TOKEN_MINUTES. Guests get none.
      handles.app.get("/internal/voice/setup", async (c) => {
        const raw = sessionTokenFrom(c.req.raw.headers);
        const person = raw ? await signedPersonOf(sql, raw) : undefined;
        if (!person) return c.json({ error: "unauthorized" }, 401);
        const issued = voiceProxyToken(secret, { org: person.org, user: person.userId });
        return c.json({ baseUrl: `${engineUrl}/internal/voice/v1`, apiKey: issued.token, expiresAt: issued.expiresAt });
      });
      handles.app.all("/internal/voice/v1/*", async (c) => {
        const path = new URL(c.req.url).pathname.replace(/^\/internal\/voice\/v1\//, "");
        return forwardVoice(
          {
            gatewayUrl,
            gatewayKey: readGatewayKey(dir, env),
            engineSecret: secret,
            credits: pulsarSocket ? socketTransport(pulsarSocket, secret) : undefined,
            belongs: async (who) => ((await sql(`SELECT 1 FROM member WHERE "userId" = $1 AND "organizationId" = $2`, [who.user, who.org])) as unknown[]).length > 0,
          },
          path,
          c.req.raw,
        );
      });
    }
  }

  // Pulsar plugins (Ray 11-21): one plugin per Pulsar area, on for every business whose plan has them. The proxy
  // calls Pulsar's /api/resource at STICKS_PULSAR_URL (in the same container) Ray 11-22: each Stick is its own
  // Pulsar user with its own role, so the call uses that Stick's token (pulsar_token_<stick>), never a shared
  // account. The person who asked or approved goes along as X-Requested-By for Pulsar's record trail.
  {
    const engineUrl = env.STICKS_ENGINE_URL?.trim().replace(/\/+$/, "");
    const pulsarUrl = env.STICKS_PULSAR_URL?.trim().replace(/\/+$/, "");
    const secret = engineSecretFrom(dir);
    if (engineUrl && /^https:\/\//.test(engineUrl) && pulsarUrl && secret) {
      await sql(STICK_TOKENS_TABLE_SQL, []);
      await sql(LOCALE_TABLE_SQL, []);
      await sql(HARNESS_EVENTS_TABLE_SQL, []);
      const fixTries = new FixTries();
      const recordHarness = safeRecorder(sql, (msg, f) => console.log(JSON.stringify({ msg, ...f })));
      // "I'm stuck" card (stuck-cards.ts, queue item 62): when the harness gives up on a step, the engine posts what the
      // Stick tried, where it stopped and what it needs in that chat, with no model turn; the answer starts it again.
      const savedKey = (stick: string, thread: string, tool: string) => fixTries.key(stick, thread, `${tool}#saved`);
      const stuckSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks stuck cards", fn);
      const stuckStore = stuckCardStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
      const stuckCloser = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} });
      const stuckDeps: StuckCardDeps = {
        query: sql,
        chat: (stick, threadId) => stuckSys(() => stuckStore.chat(stick, threadId)),
        postAsk: (chat, block) => stuckSys(() => stuckStore.postAsk(chat, block)),
        closeAsk: (a) => stuckSys(() => stuckCloser.closeAsk(a)),
        startStick: (chat, prompt) => stuckSys(() => stuckStore.startStick(chat, prompt)),
        clearTries: (stick, thread, tool) => {
          fixTries.clear(fixTries.key(stick, thread, tool));
          fixTries.clear(savedKey(stick, thread, tool));
        },
      };
      askAnswerHooks.push((input) => answerStuckCard(stuckDeps, input));
      /** Posts the card; true when one is in the chat. A failure is logged and the Stick is told to say it itself. */
      const raiseStuck = (stick: string, thread: string, tool: string, step: StuckStep) =>
        raiseStuckCard(stuckDeps, stick, thread, tool, step).catch((error) => {
          console.log(JSON.stringify({ msg: "stuck card not posted", tool, error: String(error) }));
          return false;
        });
      // Hand-off from Pulsar's first start (Ray 11-22 "Agreed"): Pulsar creates the Stick's account itself and posts
      // its token here once with the engine secret. Body {user, token}.
      handles.app.post("/internal/sticks/:stick/pulsar-token", async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stickId = c.req.param("stick");
        const body = (await c.req.json().catch(() => ({}))) as { user?: unknown; token?: unknown };
        if (!validStickId(stickId) || typeof body.user !== "string" || !body.user || typeof body.token !== "string" || !body.token) {
          return c.json({ error: "stick, user and token are required" }, 400);
        }
        await saveStickToken(sql, stickId, body.user, body.token, secret);
        return c.json({ ok: true });
      });
      await seedEmailPlugin(sqlDraftRepository(sql), engineUrl);
      // Email plugin (email-plugin.ts): the Stick's own Pulsar account calls the one gateway with cmd; Pulsar picks
      // the mailbox of the person in X-Requested-By and refuses a call nobody asked for.
      // Tenders plugin (tenders-plugin.ts) rides the same path: reads run free, accept is a write and asks the owner.
      await seedTendersPlugin(sqlDraftRepository(sql), engineUrl);
      // tenders_submit: a POST, so it runs only after the owner tapped Approve on its card. It opens the portal's
      // Submit lock for this Stick, once, for 15 minutes (Ray 2026-12-06: only the owner approves a submit).
      handles.app.post("/internal/tenders/submit", async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const site = await pulsarSiteForStick(sql, stick);
        if (!pluginAllowed(await readSitePlan(sql, site ?? ""), TENDERS_PLUGIN_NAME)) return c.json({ error: NOT_IN_PLAN }, 403);
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const portal = portalOf(String(body.portal_url ?? ""), portalHosts(env));
        if (!portal) return c.json({ error: "portal_url must be the tender portal's page" }, 400);
        // What the last pack still missed has to stand on the card that the owner approved (tender-open.ts).
        if (!FUNDER_SITES.includes(portal)) {
          const slug = typeof body.slug === "string" ? body.slug.trim().slice(0, 200) : "";
          const org = ((await sql(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stick])) as { org?: string }[])[0]?.org;
          const locked = org ? staysLocked(await packStore(sql).openOf(org, slug), body.still_open, Boolean(slug)) : undefined;
          if (locked) return c.json({ error: locked }, 409);
        }
        const until = tenderLock.unlock(stick, portal);
        return c.json({ status: "approved", portal, until: new Date(until).toISOString(), note: "Click Submit once now, then save the portal's reference number." });
      });
      // tenders_equity: may an investor be suggested to the owner? Plain code decides and posts the card (equity-asks.ts).
      let askInvestors: ((stick: string, need: Record<string, unknown>) => Promise<EquityAnswer>) | undefined;
      handles.app.post("/internal/tenders/equity", async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        if (!askInvestors) return c.json({ error: "The engine is still starting. Try again in a minute." }, 503);
        return c.json(await askInvestors(stick, (await c.req.json().catch(() => ({}))) as Record<string, unknown>));
      });
      // A file that came with an email is read in the sandbox, in its business's turn, and not kept (open-file.ts).
      const openFileFor = (stick: string, site: string | null | undefined, { features }: Awaited<ReturnType<typeof readSitePlan>>) => (file: AttachedFile) =>
        openAttachedFile(file, {
          stick,
          job: { tenant: site ?? `stick:${stick}`, plan: features.operator || features.assign_people ? "team" : "standard" },
          helper: helperFromEnv(env),
        });
      /** Where the Stick's own file tools look for that path (placeOf): both must mean the same file. */
      const placeOnComputer = async (stick: string, path: string) => {
        const [at] = (await sql(`SELECT c."homeKey" AS home FROM bots b JOIN computers c ON c.id = b."computerId" WHERE b.id = $1`, [stick])) as Array<{ home: string }>;
        return placeOf(at?.home ?? stick, path, stick);
      };
      /** A file on the Stick's own computer. The helper keeps reads inside that Stick's folder. */
      const readOnComputer = (stick: string) => async (path: string) => {
        const socket = (env.STICKS_SANDBOX_SOCKET ?? "").trim() || "/run/sticks/sandbox.sock";
        const got = (await sendToHelper(socket, { op: "readBytes", ...(await placeOnComputer(stick, path)) })) as { base64: string };
        return new Uint8Array(Buffer.from(got.base64, "base64"));
      };
      const putOnComputer = async (stick: string, path: string, bytes: Uint8Array) => {
        const socket = (env.STICKS_SANDBOX_SOCKET ?? "").trim() || "/run/sticks/sandbox.sock";
        await sendToHelper(socket, { op: "writeBytes", ...(await placeOnComputer(stick, path)), base64: Buffer.from(bytes).toString("base64") });
      };
      // The documents, the checklist and the pack of an accepted tender (tender-tools.ts): the engine answers these itself.
      const tenderWork = tenderTools({
        reader: tenderReader({ helper: helperFromEnv(env) }),
        store: packStore(sql),
        heard: (call) => wordsOfPerson({ query: sql, prisma: handles.prisma, asSystem: (fn) => runAsSystem("tender pack: what the owner wrote", fn) }, call.stick, call.requestedBy),
        put: putOnComputer,
        today: () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg" }).format(new Date()),
        pulsar: async (call, cmd, payload) => {
          const token = (await stickToken(sql, call.stick, secret)) ?? readSecret(`pulsar_token_${call.stick}`, dir);
          const res = await fetchForSite(await pulsarSiteForStick(sql, call.stick))(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: { authorization: `token ${token}`, "content-type": "application/json", ...requesterHeaders(secret, call.stick, call.requestedBy) },
            body: JSON.stringify({ cmd, payload }),
          });
          const out = (await res.json().catch(() => ({}))) as { message?: unknown };
          return res.ok ? out.message : { status: "error", message: res.status === 403 ? "Only who runs the business may ask this." : "Pulsar did not answer. Try again in a minute." };
        },
      });
      for (const op of ["read", "checklist", "pack"] as const) handles.app.on(op === "read" ? "GET" : "POST", `/internal/tenders/${op}`, async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const site = await pulsarSiteForStick(sql, stick);
        if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
        const plan = await readSitePlan(sql, site ?? "");
        if (!pluginAllowed(plan, TENDERS_PLUGIN_NAME)) return c.json({ error: NOT_IN_PLAN }, 403);
        const org = ((await sql(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stick])) as { org?: string }[])[0]?.org;
        if (!org) return c.json({ error: "unknown Stick" }, 403);
        const args = op === "read" ? Object.fromEntries(new URL(c.req.url).searchParams) : ((await c.req.json().catch(() => ({}))) as Record<string, unknown>);
        const { status, body } = await tenderWork[op]({ stick, org, job: { tenant: site ?? `stick:${stick}`, plan: plan.features.operator || plan.features.assign_people ? "team" : "standard" }, requestedBy: c.req.header("x-sticks-requested-by") }, args);
        return c.json(body, status);
      });
      const gatewayRoutes = [
        ["/internal/email/:op", emailGatewayRequest, EMAIL_PLUGIN_NAME],
        ["/internal/tenders/:op", tendersGatewayRequest, TENDERS_PLUGIN_NAME],
      ] as const;
      for (const [route, mapCall, plugin] of gatewayRoutes) handles.app.all(route, async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        try {
          const body = c.req.method === "GET" ? {} : ((await c.req.json().catch(() => ({}))) as Record<string, unknown>);
          const r = mapCall(c.req.param("op"), c.req.method, new URL(c.req.url).searchParams, body);
          const stick = c.req.header("x-sticks-stick") ?? "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
          // Email attachments are paths on the Stick's own computer: read them there and send the bytes on to Pulsar,
          // which attaches them.
          if (plugin === EMAIL_PLUGIN_NAME && Array.isArray(r.payload.attachments)) {
            r.payload.attachments = await loadAttachments(r.payload.attachments as string[], readOnComputer(stick));
          }
          const requestedBy = c.req.header("x-sticks-requested-by");
          let token = await stickToken(sql, stick, secret);
          if (!token) {
            try {
              token = readSecret(`pulsar_token_${stick}`, dir);
            } catch {
              return c.json({ error: "This Stick has no Pulsar account yet" }, 503);
            }
          }
          const site = await pulsarSiteForStick(sql, stick);
          if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
          // Plan gating (Ray 12-04): a plugin the tenant's plan switches off is refused here, whatever the Stick tries.
          const plan = await readSitePlan(sql, site ?? "");
          if (!pluginAllowed(plan, plugin)) return c.json({ error: planRefusal(plugin) }, 403);
          const res = await fetchForSite(site)(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: {
              authorization: `token ${token}`,
              "content-type": "application/json",
              ...requesterHeaders(secret, stick, requestedBy),
            },
            body: JSON.stringify(r),
          });
          if (plugin === EMAIL_PLUGIN_NAME && c.req.param("op") === "open_file") {
            // Pulsar's answer holds the file itself: it is opened here and goes no further.
            return c.json(await openedEmailFile(await res.text(), new URL(c.req.url).searchParams, openFileFor(stick, site, plan)));
          }
          return new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json" } });
        } catch (error) {
          if (error instanceof EmailProxyError || error instanceof TendersProxyError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
      // Tender finds with no model (tender-asks.ts, Ray 2026-12-11): an hourly look posts the daily round of the best
      // matches as cards of the chief of the business they fit; the Stick starts only when the owner taps Accept.
      {
        const tenderSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks tender finds", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        void tenderSys(() => store.fixOldTriggers()).then(
          (n) => n && logger.info("tender finds: fixed old card triggers", { runs: n }),
          (e) => logger.warn("tender finds: fixing old card triggers failed", { error: String(e) }),
        );
        const tenderPulsar = async (botId: string, cmd: string, payload: Record<string, unknown>, owner?: string): Promise<unknown> => {
          const token = (await stickToken(sql, botId, secret)) ?? readSecret(`pulsar_token_${botId}`, dir);
          const site = await pulsarSiteForStick(sql, botId);
          const res = await fetchForSite(site)(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: { authorization: `token ${token}`, "content-type": "application/json", ...requesterHeaders(secret, botId, owner) },
            body: JSON.stringify({ cmd, payload }),
          });
          const out = (await res.json().catch(() => ({}))) as { message?: unknown };
          if (!res.ok) {
            logger.warn("tender finds: Pulsar refused", { cmd, status: res.status, site: site ?? "" });
            throw new Error(`tenders: Pulsar answered ${res.status}`);
          }
          return out.message;
        };
        const tenderDeps: TenderAskDeps = {
          query: sql,
          chiefs: () => businessChiefs(sql),
          businessName: (chief) => companyName(sql, chief.org, secret),
          allowed: async (botId) => {
            const site = await pulsarSiteForStick(sql, botId);
            if (!site && (await hasSharedTenants(sql))) return false;
            // The owner opts in by choosing what to look for in the app (Pulsar answers no matches until then), so
            // only the plan gates the finds.
            return pluginAllowed(await readSitePlan(sql, site ?? ""), TENDERS_PLUGIN_NAME);
          },
          pulsar: (botId, cmd, payload) => tenderPulsar(botId, cmd, payload),
          pulsarForOwner: async (lead, cmd, payload) => {
            const owner = await pulsarNameFor(sql, lead.id, lead.userId);
            if (!owner) throw new Error("tenders: Pulsar has no name for the Stick's owner");
            return tenderPulsar(lead.id, cmd, payload, owner);
          },
          localNow: () => new Date(Date.now() + offset * 60_000).toISOString().slice(0, 16),
          postAsk: (lead, text, detail, tender, card) => tenderSys(() => store.postAsk(lead, text, detail, tender, card)),
          postNote: (lead, text) => tenderSys(() => store.postNote(lead, text)),
          closeAsk: (a) => tenderSys(() => store.closeAsk(a)),
          copyAsk: (a, to) => tenderSys(() => store.copyAsk(a, to)),
          withdrawAsk: (a) => tenderSys(() => store.withdrawAsk(a)),
          startStick: (lead, prompt, asked) => tenderSys(() => store.startStick(lead, prompt, asked)),
        };
        askAnswerHooks.push((input) => answerTenderAsk(tenderDeps, input));
        // The weather line of the morning brief (brief-weather.ts, agent queue item 895): plain code reads today's weather
        // from Pulsar and the morning run of the senior chief of staff (else the business's chief) gets it as a note.
        const weatherDeps: BriefWeatherDeps = {
          query: sql,
          isChief: async (botId) => (await businessChiefs(sql)).some((c) => c.id === botId),
          pulsar: (botId, cmd, payload) => tenderPulsar(botId, cmd, payload),
        };
        briefWeather = weatherDeps;
        sticksRunNotes.push((r) => briefWeatherForRun(weatherDeps, r));
        askInvestors = (stick, need) => suggestEquity(tenderDeps, stick, need);
        const look = () => {
          const local = new Date(Date.now() + offset * 60_000);
          return settleTenderAsks(tenderDeps)
            .then((n) => n && logger.info("tender finds: took back cards that were not at their business's chief", { cards: n }))
            .catch((error) => logger.error("settling tender finds failed", error))
            .then(() => withdrawUnfitAsks(tenderDeps))
            .then((n) => (n.taken || n.back) && logger.info("tender finds: cards that the picks no longer fit went, or came back", n))
            .catch((error) => logger.error("taking back tender finds that no longer fit failed", error))
            .then(() => withdrawClosedEquity(tenderDeps))
            .catch((error) => logger.error("taking back investor cards failed", error))
            .then(() => raiseTenderAsks(tenderDeps, { day: local.toISOString().slice(0, 10), hour: local.getUTCHours() }))
            .catch((error) => logger.error("tender finds failed", error))
            .then(() => openEarlierProjects(tenderDeps))
            .catch((error) => logger.error("opening earlier tender projects failed", error))
            .then(() => giveBriefings(tenderDeps))
            .catch((error) => logger.error("giving tender briefings to their owners failed", error))
            .then(() => remindOfTenders(tenderDeps))
            .catch((error) => logger.error("reminding of tenders that close and papers that run out failed", error))
            .then(() => readBriefings(tenderDeps))
            .catch((error) => logger.error("reading recorded briefings failed", error))
            .then(() => planAccepted(tenderDeps))
            .catch((error) => logger.error("planning accepted tenders and grants failed", error));
        };
        handles.app.post("/internal/briefings/look", async (c) => {
          const raw = sessionTokenFrom(c.req.raw.headers);
          const { status, body } = await lookForPerson(tenderDeps, raw ? await signedPersonOf(sql, raw) : undefined);
          return c.json(body, status);
        });
        const lookOnce = once(look);
        setTimeout(() => void lookOnce(), 60_000).unref();
        setInterval(() => void lookOnce(), TENDER_ASK_EVERY_MS).unref();
      }
      // Projects whose date has passed (project-offers.ts, Ray 2026-12-23): the chief of staff of each business asks on
      // a card whether to delete, keep or archive one. Plain code, no model; Pulsar checks that the tap was the owner's.
      {
        const offerSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks project offers", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: async () => {} });
        const tellTenders = async (botId: string, cmd: string, payload: Record<string, unknown>, owner?: string) => {
          const token = (await stickToken(sql, botId, secret)) ?? readSecret(`pulsar_token_${botId}`, dir);
          const res = await fetchForSite(await pulsarSiteForStick(sql, botId))(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: { authorization: `token ${token}`, "content-type": "application/json", ...requesterHeaders(secret, botId, owner) },
            body: JSON.stringify({ cmd, payload }),
          });
          if (!res.ok) throw new Error(`Pulsar answered ${res.status}`);
        };
        const offerDeps: ProjectOfferDeps = {
          query: sql,
          chiefs: () => businessChiefs(sql),
          pulsar: async (org, path, body) => {
            const target = await targetForOrg(sql, org);
            if (!target) return { ok: false, reason: "no_pulsar" };
            return pulsarCall(target, path, secret, body);
          },
          bidSent: (botId, kind, slug) => tellTenders(botId, "api.sticks.tenders.submitted", { kind, slug, how: "owner" }),
          bidResult: async (botId, kind, slug, result, userId) => {
            const who = await pulsarNameFor(sql, botId, userId);
            if (who) await tellTenders(botId, "api.sticks.tenders.result", { kind, slug, result, tapped: 1 }, who);
          },
          ownerName: (org, userId) => ownerName(sql, org, userId),
          postCard: (lead, blocks, task) => offerSys(() => store.postBlocks(lead, blocks, task)),
          postNote: (lead, words) => offerSys(() => store.postNote(lead, words)),
          closeAsk: (a) => offerSys(() => store.closeAsk(a)),
          withdrawAsk: (a) => offerSys(() => store.withdrawAsk(a)),
          log: (msg, f) => logger.warn(msg, f),
        };
        const localNow = () => new Date(Date.now() + offset * 60_000);
        askAnswerHooks.push((input) => answerProjectOffer(offerDeps, input, localNow().toISOString().slice(0, 10)));
        const lookOnce = once(() => {
          const local = localNow();
          return raiseProjectOffers(offerDeps, { day: local.toISOString().slice(0, 10), hour: local.getUTCHours() })
            .then((n) => n && logger.info("project offers: posted", { cards: n }))
            .catch((error) => logger.error("project offers failed", error));
        });
        setTimeout(() => void lookOnce(), 90_000).unref();
        setInterval(() => void lookOnce(), PROJECT_OFFERS_EVERY_MS).unref();
      }
      // What Sticks write to memory for the code below, decrypted (stick-notes.ts). A note that can't be read is told once.
      const toldUnreadable = new Set<string>();
      const stickNotes = prismaStickNotes(handles.prisma, (fn) => runAsSystem("sticks notes", fn), (stick, path, error) => {
        if (toldUnreadable.has(`${stick}:${path}`)) return;
        toldUnreadable.add(`${stick}:${path}`);
        logger.warn("a Stick's note can't be read", { stick, path, error: String(error) });
      });
      void repairScrambled(sql, handles.prisma, (fn) => runAsSystem("sticks notes", fn))
        .then((n) => Object.values(n).some(Boolean) && logger.info("scrambled notes put right", n))
        .catch((error) => logger.error("putting scrambled notes right failed", error));
      // The two boards (boards.ts, Ray 2026-12-11): plain code decides when each board sits, seats fresh members from
      // their role cards, closes the sitting when the minutes are written, and archives the members. Model turns run
      // only while a board sits.
      {
        const boardSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks boards", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        // How far the business is with its plan (first-hello.ts), asked with the lead's account; meetings wait for it (onboarding-gate.ts).
        const setup = async (lead: { id: string }): Promise<SetupState | undefined> => {
          const token = (await stickToken(sql, lead.id, secret)) ?? readSecret(`pulsar_token_${lead.id}`, dir);
          if (!token) return undefined;
          const res = await fetchForSite(await pulsarSiteForStick(sql, lead.id))(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: { authorization: `token ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ cmd: "api.sticks.onboarding_status", payload: {} }),
          });
          return setupStateFrom(res.ok, await res.json().catch(() => undefined));
        };
        const onboarding = async (lead: { id: string }): Promise<OnboardingState> => onboardingStateOf(await setup(lead));
        // A new chief of staff says hello and asks its owner about the business (first-hello.ts): plain code, no model.
        const hello = (freshOnly: boolean) =>
          drainFlag.draining
            ? Promise.resolve()
            : firstHelloPass(
                {
                  query: sql,
                  state: setup,
                  businessName: (org) => companyName(sql, org, secret),
                  postNote: (stick, text) => boardSys(() => store.postNote(stick, text)),
                  accounts: ensureAccounts,
                },
                freshOnly,
              )
                .then((n) => n && logger.info("new chiefs of staff said hello", { sticks: n }))
                .catch((error) => logger.error("a new chief's hello failed", error));
        // One at a time, or two looks would say hello twice. Before the boards, whose note says the same in other words.
        let helloQueue: Promise<unknown> = Promise.resolve();
        const sayHello = (freshOnly: boolean) => (helloQueue = helloQueue.then(() => hello(freshOnly)));
        const helloOnce = once(() => sayHello(true).then(() => undefined));
        setInterval(() => void helloOnce(), FIRST_HELLO_EVERY_MS).unref();
        const sit = async () => {
          await sayHello(false);
          await boardsPass({
            query: sql,
            readNote: stickNotes.read,
            leads: () => leadSticks(sql),
            isOperator: async (lead) => {
              const op = await readOperator(sql, lead.spaceId);
              if (op?.botId !== lead.id) return false;
              const t = (await sql(`SELECT site FROM sticks_tenants WHERE space_id = $1 LIMIT 1`, [lead.spaceId])) as Array<{ site: string }>;
              return operatorAllowed(sql, t[0]?.site ?? "");
            },
            startStick: (stick, prompt) => boardSys(() => store.startStick(stick, prompt)),
            postNote: (stick, text) => boardSys(() => store.postNote(stick, text)),
            onboarding,
            business: async (lead) => lead.spaceId !== (await hubTeamSpace(sql)),
            knowledge: async (lead, sitting) => {
              const version = platformSkills.active(BOARD_KNOWLEDGE);
              const locale = await readLocale(sql, lead.id).catch(() => UNKNOWN_LOCALE);
              await platformSkills
                .made(BOARD_KNOWLEDGE, version.version, { spaceId: lead.spaceId, botId: lead.id, threadId: "" }, `${sitting.board} sitting ${sitting.id}`)
                .catch((error) => logger.error("board knowledge: version not noted", error));
              return (seat) => seatKnowledge(version.rules as BoardRules, sitting.board, seat, locale);
            },
            // Twice: a pass that was already under way when the members were made doesn't know them. The second one
            // finds nothing left to do otherwise.
            accounts: async () => {
              await ensureAccounts();
              await ensureAccounts();
            },
            investors: async (lead) => {
              const token = (await stickToken(sql, lead.id, secret)) ?? readSecret(`pulsar_token_${lead.id}`, dir);
              const res = await fetchForSite(await pulsarSiteForStick(sql, lead.id))(`${pulsarUrl}${GATEWAY_PATH}`, {
                method: "POST",
                headers: { authorization: `token ${token}`, "content-type": "application/json" },
                body: JSON.stringify({ cmd: "api.sticks.tenders.equity_get", payload: {} }),
              });
              return res.ok && ((await res.json()) as { message?: { open?: unknown } }).message?.open === true;
            },
            timezone: clock,
          }).catch((error) => logger.error("boards pass failed", error));
        };
        // Offer cards from Stick notes (instruction-offers.ts): plain code, every minute.
        const offersOnce = once(() => collectOffers(sql, stickNotes).then(() => undefined).catch((error) => logger.error("instruction offers failed", error)));
        setInterval(() => void offersOnce(), 60_000).unref();
        const noticedOnce = once(() => collectNoticed(sql, stickNotes).then(() => undefined).catch((error) => logger.error("noticed failed", error)));
        setInterval(() => void noticedOnce(), 60_000).unref();
        const sitOnce = once(sit);
        setTimeout(() => void sitOnce(), 90_000).unref();
        setInterval(() => void sitOnce(), 15 * 60_000).unref();
        // Meetings that grow with headcount (rhythm.ts): Friday report always, Monday team meeting from 3 people,
        // huddle from 6. Headcount is Pulsar's count of people (api.sticks.headcount), asked with the lead's account.
        const people = async (lead: { id: string }) => {
          const token = (await stickToken(sql, lead.id, secret)) ?? readSecret(`pulsar_token_${lead.id}`, dir);
          if (!token) return undefined;
          const res = await fetchForSite(await pulsarSiteForStick(sql, lead.id))(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: { authorization: `token ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ cmd: "api.sticks.headcount", payload: {} }),
          });
          if (!res.ok) return undefined;
          const out = ((await res.json().catch(() => ({}))) as { message?: { people?: unknown } }).message;
          return typeof out?.people === "number" ? out.people : undefined;
        };
        const rhythm = () =>
          leadSticks(sql)
            .then((leads) => syncRhythm(sql, leads, people, onboarding, clock, (id, at) => handles.jobs.enqueue(routineWakeupJob(id, at))))
            .catch((error) => logger.error("meeting rhythm failed", error));
        const rhythmOnce = once(rhythm);
        setTimeout(() => void rhythmOnce(), 120_000).unref();
        setInterval(() => void rhythmOnce(), 15 * 60_000).unref();
      }
      // Plugins repo tools (plugin-tools.ts, patch 0040). The run sends the Stick and the person who asked; the tool
      // runs here with that person's shared connection, and its Pulsar calls go out on the Stick's own account.
      // One gateway call as this Stick for the person who asked (plugin tools, and which apps that person connected).
      const stickGateway = async (stick: string, requestedBy: string | undefined): Promise<GatewayCall | undefined> => {
        let token = await stickToken(sql, stick, secret);
        if (!token) {
          try {
            token = readSecret(`pulsar_token_${stick}`, dir);
          } catch {
            return undefined;
          }
        }
        const site = await pulsarSiteForStick(sql, stick);
        return async (cmd: string, payload: Record<string, unknown>): Promise<unknown> => {
          const res = await fetchForSite(site)(`${pulsarUrl}${GATEWAY_PATH}`, {
            method: "POST",
            headers: {
              authorization: `token ${token}`,
              "content-type": "application/json",
              ...requesterHeaders(secret, stick, requestedBy),
            },
            body: JSON.stringify({ cmd, payload }),
          });
          return gatewayAnswer(res, await res.text());
        };
      };
      appGateway = stickGateway;
      let businessDetailsAsker: (stick: string, runId: string) => Promise<string | undefined> = async () => undefined;
      const businessDetails = new BusinessDetails({
        stick: async (id) => ((await sql(`SELECT id, "spawnKey" FROM bots WHERE id = $1`, [id])) as Array<{ id: string; spawnKey: string | null }>)[0],
        asker: (stick, runId) => businessDetailsAsker(stick, runId),
        gateway: stickGateway,
        hours: async (stick) => {
          const org = await orgOfStick(sql, stick);
          const held = org ? await new DutyStore(sql).companyHours(org) : null;
          return held?.source === "owner" ? held.hours : undefined;
        },
      });
      const bringOverAsk = askLook((s) => isChiefOfStaff(sql, s), stickGateway); // bring-over.ts
      // Regular work offered when an app is connected (routine-offers.ts, queue item 298). Which apps are connected is
      // read every few minutes with the lead's account for each owner; an app the plan leaves out, or one paused
      // because the company uses another for its job, is left alone.
      {
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        const connections = once(() =>
          askOnConnect({
            query: sql,
            leads: () => leadSticks(sql),
            apps: Object.keys(PLUGIN_TOOLS),
            label: pluginLabel,
            owners: async (lead) => {
              const [at] = (await sql(`SELECT "organizationId" AS org FROM spaces WHERE id = $1`, [lead.spaceId])) as Array<{ org: string }>;
              return at ? ownersOf(sql, at.org) : [];
            },
            connected: async (lead, ownerId, app) => {
              const site = await pulsarSiteForStick(sql, lead.id);
              if (!pluginAllowed(await readSitePlan(sql, site ?? ""), app)) return undefined;
              const name = await nameFor(lead.id, ownerId);
              const call = name ? await stickGateway(lead.id, name) : undefined;
              const status = call ? await call(`api.connectors.${app}.status`, {}) : undefined;
              return (status as { paused?: unknown } | undefined)?.paused === true ? undefined : connectedFrom(status);
            },
            startStick: (stick, prompt) => runAsSystem("sticks routine offers", () => store.startStick(stick, prompt)),
            forget: forgetConnectedApps,
          }).catch((error) => logger.error("asking for regular work failed", error)),
        );
        setTimeout(() => void connections(), 100_000).unref();
        setInterval(() => void connections(), CONNECTIONS_EVERY_MS).unref();
        const duties = new DutyStore(sql);
        const cards = once(() =>
          duties
            .ensure()
            .then(() => collectRoutineOffers(sql, stickNotes, async (bot) => (await duties.get(bot)).hours, clock))
            .catch((error) => logger.error("regular work offers failed", error)),
        );
        setInterval(() => void cards(), 60_000).unref();
      }
      // Refund asks (refund-asks.ts, Ray 2026-12-13): the hub's Stick shows each Requested refund as an Approve/Decline card.
      // Plain code: the hub's lead Stick lists the refunds, and the owner's answer goes to the hub as the owner.
      {
        const refundSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks refund asks", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        const refundDeps: RefundAskDeps = {
          query: sql,
          leads: async () =>
            (await sql(`SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" = $1 AND "archivedAt" IS NULL`, [LEAD_SPAWN_KEY])) as Array<{
              id: string;
              spaceId: string;
              userId: string;
            }>,
          requested: async (lead) => {
            const call = await stickGateway(lead.id, undefined);
            if (!call) return [];
            const out = (await call("control:refund_list", { state: "Requested" })) as { ok?: unknown; refunds?: unknown };
            return out && typeof out === "object" && (out as { ok?: unknown }).ok === true && Array.isArray(out.refunds) ? (out.refunds as HubRefund[]) : [];
          },
          postAsk: (lead, text, detail) => refundSys(() => store.postAsk(lead, text, detail, undefined, { actions: REFUND_ACTIONS, task: REFUND_TASK })),
          postNote: (lead, text) => refundSys(() => store.postNote(lead, text)),
          closeAsk: (a) => refundSys(() => store.closeAsk(a)),
          ownerEmail: async (userId) => ((await sql(`SELECT email FROM "user" WHERE id = $1`, [userId])) as Array<{ email?: string }>)[0]?.email,
          command: async (botId, requestedBy, cmd, payload) => {
            const call = await stickGateway(botId, requestedBy);
            if (!call) throw new Error("This Stick has no Pulsar account yet");
            return call(cmd, payload);
          },
          approvalProof: (verb, refund, approver) => refundApprovalProof(secret, verb, refund, approver, Math.floor(Date.now() / 1000)),
        };
        askAnswerHooks.push((input) => answerRefundAsk(refundDeps, input));
        const refundLook = once(() => raiseRefundAsks(refundDeps).catch((error) => logger.error("refund asks failed", error)));
        setTimeout(() => void refundLook(), 90_000).unref();
        setInterval(() => void refundLook(), REFUND_ASK_EVERY_MS).unref();
      }
      // A Stick says what isn't connected before it starts, on a card with a Connect button (connect-card.ts, patch 0105).
      {
        const connectSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks connect card", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        /** Whether the person that Pulsar knows by this name is the business's owner or an admin. */
        const runsBusiness = async (org: string, stick: string, name: string): Promise<boolean> => {
          const people = (await sql(`SELECT "userId" AS id, role FROM member WHERE "organizationId" = $1`, [org])) as Array<{ id: string; role: string | null }>;
          for (const p of people) if (holdsOrgAdminRole(p.role) && (await nameFor(stick, p.id))?.toLowerCase() === name.toLowerCase()) return true;
          return false;
        };
        /** What the plan has and a person can sign in to in the app. `fresh`: asked of Pulsar now. */
        const statesOf = async (stick: string, name: string | undefined, fresh: boolean): Promise<States> => {
          const call = name ? await stickGateway(stick, name) : undefined;
          if (!call) return {};
          const plan = await readSitePlan(sql, (await pulsarSiteForStick(sql, stick)) ?? "");
          const approved = await approvedPlugins(sql);
          const all: States = fresh ? await readAppStates(call) : await appStates(`${stick}:${name!.toLowerCase()}`, call);
          const has = (app: string) => pluginAllowed(plan, app) && (app !== EMAIL_PLUGIN_NAME || approved.has(app));
          const out: Record<string, States[string]> = Object.fromEntries(Object.entries(all).filter(([app]) => SIGN_IN.includes(app) && has(app)));
          if (githubConfig && approved.has(GITHUB_PLUGIN_NAME) && has(GITHUB_PLUGIN_NAME)) {
            const [at] = (await sql(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stick])) as Array<{ org: string }>;
            // `ready`: whether this person may connect it, as /internal/github/install-link checks again.
            if (at) out.github = { connected: (await githubStatus(sql, at.org, true)).connected || (await lentFor(stick, name)).length > 0, ready: await runsBusiness(at.org, stick, name!) };
          }
          return out;
        };
        /** Whether the business of this Stick keeps its books in Pulsar. */
        const booksHereFor = async (stick: string, name: string, states: States): Promise<boolean> => {
          const site = await pulsarSiteForStick(sql, stick);
          const call = await stickGateway(stick, name);
          if (!site || !call) return false;
          return booksAreHere({ open: pluginAllowed(await readSitePlan(sql, site), "pulsar-accounts"), paused: await pausedProviders(site, call), states });
        };
        const companyOfStick = async (stick: string): Promise<string> => {
          const [at] = (await sql(`SELECT s."organizationId" AS org, s.name FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stick])) as Array<{ org: string; name: string }>;
          return ((at && (await companyName(sql, at.org, secret))) || at?.name || "One of your businesses").replace(/\s+/g, " ").trim().slice(0, 80);
        };
        const connectDeps: ConnectDeps = {
          query: sql,
          states: async (stick, userId) => statesOf(stick, await nameFor(stick, userId), true),
          postAsk: (stick, text, detail, actions) => connectSys(() => store.postAsk(stick, text, detail, undefined, { actions, task: CONNECT_TASK, json: true })),
          postNote: (stick, text) => connectSys(() => store.postNote(stick, text)),
          closeAsk: (a) => connectSys(() => store.closeAsk(a)),
          startStick: (stick, prompt) => connectSys(() => store.startStick(stick, prompt, true)),
          forget: forgetConnectedApps,
          // The person who asked owns Sticks Platforms too, by Pulsar's word at this moment, and its senior chief is there.
          senior: async (stick, userId) => {
            const name = await nameFor(stick, userId);
            if (!name || !(await platformIsAbove(await stickGateway(stick, name)))) return undefined;
            const chief = await seniorChiefOfOwner(sql, env);
            if (!chief || (await nameFor(chief.id, chief.userId))?.toLowerCase() !== name.toLowerCase()) return undefined;
            return { chief, business: await companyOfStick(stick) };
          },
          waiting: async (chief, need) => {
            const senior = await seniorChiefOfOwner(sql, env);
            if (senior?.id !== chief.id) return [];
            const names: string[] = [];
            for (const { stick, userId } of await askedHigher(sql, need)) {
              const name = await nameFor(stick, userId);
              if (name && (await platformIsAbove(await stickGateway(stick, name)))) names.push(await companyOfStick(stick));
            }
            return [...new Set(names)];
          },
        };
        askAnswerHooks.push((input) => answerConnectCard(connectDeps, input));
        const connectLook = once(() => connectPass(connectDeps).then(() => undefined, (error) => logger.error("connect card pass failed", error)));
        setInterval(() => void connectLook(), CONNECT_LOOK_MS).unref();
        /** Who asked, when it is a person's own ask: not a check or a brief the engine scheduled, which opens less. */
        const ownAsk = async (stick: string, runId: unknown, someoneElse: boolean) => {
          const asked = typeof runId === "string" && runId ? await askerOfRun(askerDeps, stick, runId, someoneElse) : undefined;
          const who = await madeFor(stick, asked);
          return asked && who && NEW_WORK_TOOLS.every((tool) => who.covers(tool)) ? { userId: asked.userId, name: who.name, routine: asked.routineId !== undefined } : undefined;
        };
        /**
         * Who a connect card can be for in this run. Beside a person's own ask that is the person of a brief the engine gave
         * the Stick: `there` once they answered a question in that very run. A card nobody answered in time, or put away, is
         * not an answer. The card opens nothing by itself: they still sign in themselves.
         */
        const cardFor = async (stick: string, runId: unknown, someoneElse: boolean) => {
          const own = await ownAsk(stick, runId, someoneElse);
          if (own) return { ...own, there: true };
          const asked = typeof runId === "string" && runId ? await askerOfRun(askerDeps, stick, runId, someoneElse) : undefined;
          if (!asked?.routineId || asked.unasked) return undefined;
          const who = await madeFor(stick, asked);
          if (!who || who.userId !== asked.userId) return undefined;
          const said = await connectSys(() => handles.prisma.message.findMany({ where: { runId: runId as string, role: "bot" }, orderBy: { seq: "desc" }, take: 20 }));
          const there = said.some((m) => storedMessageBlocks(m as never).some((b) => b.kind === "ask" && b.status === "answered" && !b.dismissed && !b.expired));
          return { userId: asked.userId, name: who.name, routine: false, there };
        };
        sticksRunNotes.push(async (r) => {
          const who = await cardFor(r.botId, r.runId, false);
          if (!who) return undefined;
          const states = await statesOf(r.botId, who.name, false);
          const booksHere = await booksHereFor(r.botId, who.name, states);
          const missing = missingNeeds(states, booksHere);
          const note = who.there ? missingNote(missing, missing.length ? await goneWithout(sql, r.botId, who.userId) : []) : missingInBrief(missing);
          return [...(booksHere ? [BOOKS_HERE_NOTE, who.there ? BOOKS_ELSEWHERE_NOTE : ""] : []), note ?? ""].filter(Boolean).join("\n") || undefined;
        });
        // Which first numbers the business still has to choose (first-number.ts, patch 0129).
        const numbersLeft = stillOpenLook(stickGateway);
        sticksRunNotes.push(async (r) => {
          const who = await ownAsk(r.botId, r.runId, false);
          return who ? firstNumberNote(await numbersLeft(r.botId, who.name)) : undefined;
        });
        // What the business is: its own website, app, phone, address and hours (business-details.ts, patch 0173).
        sticksRunNotes.push(businessDetails.note);
        businessDetailsAsker = async (stick, runId) => {
          const who = await ownAsk(stick, runId, false);
          return who && !who.routine ? who.name : undefined;
        };
        // Whether the business ran on another system before, until somebody answered (bring-over.ts, patch 0145). Not in a routine.
        sticksRunNotes.push(async (r) => {
          const who = await ownAsk(r.botId, r.runId, false);
          return who && !who.routine && (await bringOverAsk.look(r.botId, who.name)) ? BRING_OVER_NOTE : undefined;
        });
        // The coupon form that a Stick of Sticks Platforms fills in when the platform's administrator asks for one (coupon-card.ts).
        sticksRunNotes.push((r) =>
          couponNoteForRun(
            {
              query: sql,
              asker: async (stick, runId) => {
                const who = await ownAsk(stick, runId, false);
                return who && !who.routine ? who.userId : undefined;
              },
              typed: async (threadId, stick, userId) =>
                (await connectSys(() =>
                  handles.prisma.message.findMany({ where: { threadId, thread: { botId: stick }, role: "user", authorUserId: userId }, orderBy: { seq: "desc" }, take: COUPON_LOOK_BACK, select: { blocks: true } }),
                )).map((m) => blocksText(m.blocks)),
            },
            r,
          ),
        );
        // connect_app (patch 0105). The Stick, the chat and the run come from the run itself.
        handles.app.post("/internal/connect-card", async (c) => {
          if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
          const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown; thread_id?: unknown; run_id?: unknown; someone_else?: unknown; app?: unknown };
          const stick = typeof body.stick_id === "string" ? body.stick_id : "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick) || typeof body.thread_id !== "string") return c.json({ error: "stick_id and thread_id are required" }, 400);
          const owns = (await sql(`SELECT 1 FROM threads WHERE id = $1 AND "botId" = $2`, [body.thread_id, stick])) as unknown[];
          const who = owns.length ? await cardFor(stick, body.run_id, body.someone_else !== false) : undefined;
          if (!who?.there) return c.json({ result: { error: NOBODY_THERE } });
          return c.json({ result: await showConnectCard(connectDeps, stick, who.userId, body.app, who.routine) });
        });
        // The app, after this person connected something: look now, so the Stick carries on at once.
        handles.app.post("/internal/connect-card/look", async (c) => {
          const raw = sessionTokenFrom(c.req.raw.headers);
          const who = raw ? await signedPersonOf(sql, raw) : undefined;
          if (!who) return c.json({ error: "unauthorized" }, 401);
          return c.json({ carried_on: await connectPass(connectDeps, who.userId) });
        });
      }
      // Rooms with other businesses (rooms.ts, queue item 299): Pulsar says that another business asked something, the Stick
      // the owner picked hands in an answer, and the owner sends it in the app. Between two businesses of one owner a job
      // goes to the chief of staff instead (room-jobs.ts, queue item 1004).
      {
        const roomSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks rooms", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        const duties = new DutyStore(sql);
        const roomDeps: RoomDeps = {
          query: sql,
          isOwner: async (org, userId) => (await ownerName(sql, org, userId)) !== undefined,
          held: (org) => drainFlag.draining || claudeStatus.down || drainingOrgs.has(org),
          duty: async (stick) => dutyState(await duties.get(stick), new Date()),
          personName: nameFor,
          hasAccount: async (stick) => (await stickGateway(stick, undefined)) !== undefined,
          startStick: (stick, prompt, asked, keep) => roomSys(() => store.startStick(stick, prompt, asked, undefined, keep)),
          postNote: (stick, text) => roomSys(() => store.postNote(stick, text)),
        };
        const fromPulsar = (path: string, answer: (org: string, body: Record<string, unknown>) => Promise<{ status: string }> | undefined) =>
          handles.app.post(path, async (c) => {
            if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
            const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
            const site = typeof body.site === "string" ? body.site.trim() : "";
            const tenant = site ? (knownTenant(site) ?? (await tenantBySite(sql, site))) : undefined;
            if (!tenant) return c.json({ error: "unknown site" }, 404);
            await duties.ensure();
            if (typeof body.user === "string") body.user = askedName(body.user, tenant.platform);
            const said = await answer(tenant.orgId, body);
            return said ? c.json(said) : c.json({ error: "not a call this can read" }, 400);
          });
        fromPulsar(ROOM_QUESTION_PATH, (org, body) => {
          const question = readQuestion(body);
          return question && askStick(roomDeps, org, question);
        });
        // What a job may use is looked at before each model call, which is done where calls are counted (runCredits).
        if (runCredits) {
          const limits = (roomJobs = new RoomJobCredits({
            query: sql,
            asker: askerDeps,
            isAdmin: async (stick, userId) => {
              const [at] = (await sql(`SELECT m.role FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN member m ON m."organizationId" = s."organizationId" WHERE b.id = $1 AND m."userId" = $2`, [stick, userId])) as Array<{ role: string | null }>;
              return holdsOrgAdminRole(at?.role);
            },
            postAsk: (stick, text, detail, actions, task) => roomSys(() => store.postAsk(stick, text, detail, undefined, { actions, task })),
            postNote: (stick, text) => roomSys(() => store.postNote(stick, text)),
            closeAsk: (a) => roomSys(() => store.closeAsk(a)),
            startStick: (stick, prompt, keep) => roomSys(() => store.startStick(stick, prompt, true, undefined, keep)),
            keepBrief: (stick, prompt) => roomSys(() => store.keepTask(stick, prompt)),
            brief: (id) => roomSys(() => store.readTask(id)),
            tell: async (stick, job, used) => void (await (await stickGateway(stick, undefined))?.("api.rooms.job_waits", { job, used })),
          }));
          askAnswerHooks.push((input) => limits.answer(input));
          sticksTurnSteers.push(limits.steer);
          runFinishedHooks.push(limits.finished);
          fromPulsar(LIMITED_JOB_PATH, (org, body) => {
            const job = readJob(body);
            return job && askChief(roomDeps, org, job, limits);
          });
        }
        fromPulsar(ROOM_JOB_PATH, (org, body) => {
          const job = readJob(body);
          return job && askChief(roomDeps, org, job, roomJobs);
        });
        fromPulsar(ROOM_NOTE_PATH, (org, body) => {
          const note = readNote(body);
          return note && tellOwner(roomDeps, org, note);
        });
        // The morning briefing of the chiefs of staff to the senior one (weekly-briefing.ts).
        const briefingDeps: BriefingDeps = { ...roomDeps, comes: briefComes, startReport: (stick, prompt, briefId) => roomSys(() => store.startStick(stick, prompt, false, briefId)) };
        fromPulsar(BRIEFING_WHEN_PATH, (org, body) => {
          const user = readBriefingWhen(body);
          return user ? whenBriefed(briefingDeps, org, user) : undefined;
        });
        fromPulsar(BRIEFING_ASK_PATH, (org, body) => {
          const asked = readBriefingAsk(body);
          return asked && askForBriefing(briefingDeps, org, asked);
        });
        const fromStick = (path: string, answer: (stick: string, asked: string | undefined, body: Record<string, unknown>) => Promise<HandInReply>) =>
          handles.app.post(path, async (c) => {
            if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
            const stick = c.req.header("x-sticks-stick") ?? "";
            if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
            const site = await pulsarSiteForStick(sql, stick);
            if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
            const r = await answer(stick, c.req.header("x-sticks-requested-by"), (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
            return c.json(r.body, r.status);
          });
        fromStick(ROOM_ANSWER_PATH, (stick, _asked, body) => handInAnswer((id) => stickGateway(id, undefined), stick, body));
        fromStick(BUSINESS_JOB_PATH, (stick, asked, body) => businessJob({
          isChief: (s) => isChiefOfStaff(sql, s), mayBrief: (s) => mayBrief(sql, s), gateway: stickGateway,
          readFile: (s, path) => readOnComputer(s)(path), writeFile: putOnComputer,
          handedIn: async (s, job) => {
            const [at] = (await sql(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [s])) as Array<{ org: string }>;
            if (at) await roomJobs?.handedIn(at.org, job);
          },
        }, stick, asked, body));
        const briefDeps = { isChief: (s: string) => isChiefOfStaff(sql, s), isSenior: (s: string) => isSeniorChief(sql, s), gateway: stickGateway };
        fromStick(WEEKLY_BRIEF_PATH, (stick, asked, body) => weeklyBrief(briefDeps, stick, asked, body));
        // The senior chief of staff and the chiefs of the same owner's businesses (chief-talk.ts, patch 0154).
        const chiefCalls = {
          [CHIEF_ASK_PATH]: (org: string, body: Record<string, unknown>) => {
            const asked = readChiefAsk(body);
            return asked && wakeChief(roomDeps, org, asked);
          },
          [CHIEF_HEARD_PATH]: (org: string, body: Record<string, unknown>) => {
            const heard = readChiefHeard(body);
            return heard && tellSenior(roomDeps, org, heard);
          },
        };
        fromPulsar(CHIEF_ASK_PATH, chiefCalls[CHIEF_ASK_PATH]);
        fromPulsar(CHIEF_HEARD_PATH, chiefCalls[CHIEF_HEARD_PATH]);
        const chiefDeps: ChiefTalkDeps = {
          ...briefDeps,
          passOn: async (path, body) => {
            const site = typeof body.site === "string" ? body.site : "";
            const tenant = site ? (knownTenant(site) ?? (await tenantBySite(sql, site))) : undefined;
            if (!tenant) return undefined;
            await duties.ensure();
            const user = typeof body.user === "string" ? askedName(body.user, tenant.platform) : body.user; // as fromPulsar does
            return (await chiefCalls[path](tenant.orgId, { ...body, user }))?.status;
          },
        };
        fromStick(ASK_CHIEF_PATH, (stick, asked, body) => askChiefOf(chiefDeps, stick, asked, body));
        fromStick(ANSWER_SENIOR_PATH, (stick, asked, body) => answerSenior(chiefDeps, stick, asked, body));
        fromStick(ANSWER_CHIEF_PATH, (stick, asked, body) => answerChief(chiefDeps, stick, asked, body));
        // Who is on a Stick's team, at every turn, and for the senior chief of staff which companies it reaches (team-note.ts).
        const teamNotes = new TeamNotes({
          query: sql,
          seniorOf: (stick) => seniorOf(sql, stick, platformOwners),
          companies: async (stick, userId) => {
            const who = await nameFor(stick, userId);
            const call = who ? await stickGateway(stick, who) : undefined;
            const got = (await call?.("api.chiefs.companies", {})) as { companies?: Array<{ company?: unknown }> } | undefined;
            return Array.isArray(got?.companies) ? got.companies.map((c) => String(c.company ?? "")).filter(Boolean) : undefined;
          },
        });
        sticksRunNotes.push(teamNotes.note);
        // When the owner who asks is free, over all their businesses (owner-time.ts, patch 0132, queue item 782).
        const freeDeps = { isChief: briefDeps.isChief, gateway: stickGateway, facts: async (s: string) => timeFacts(sql, s, await clock(s)) };
        fromStick(OWNER_TIME_PATH, (stick, asked, body) => ownerFreeTime(freeDeps, stick, asked, body));
        // Businesses and places by location (places.ts, patch 0159, agent queue item 1240).
        const placeDeps = { gateway: stickGateway, country: async (s: string) => (await readLocale(sql, s)).country };
        fromStick(PLACES_PATH, (stick, asked, body) => findPlaces(placeDeps, stick, asked, body));
        // How the business is doing, counted by Pulsar: for whoever asks, and under the brief, the report and the review (business-figures.ts, patch 0171).
        const figuresDeps: FiguresDeps = {
          query: sql, nameFor, gateway: stickGateway, isSenior: briefDeps.isSenior,
          open: async (stick, asked) => {
            if (accessApproval && !(await maySee(sql, stick, "Sales Invoice"))) return false;
            const site = await pulsarSiteForStick(sql, stick);
            if (!pluginAllowed(await readSitePlan(sql, site ?? ""), pluginName("accounts"))) return false;
            const call = await appGateway?.(stick, asked).catch(() => undefined);
            return !call || !(await pausedProviders(site ?? stick, call)).includes(pluginName("accounts"));
          },
        };
        fromStick(FIGURES_PATH, (stick, asked, body) => businessFigures(figuresDeps, stick, asked, body));
        sticksRunNotes.push((r) => figuresForRun(figuresDeps, r));
        // A new business of the platform's owner and its team: their senior chief of staff says so once (new-business-news.ts).
        const newsOnce = once(() =>
          drainFlag.draining
            ? Promise.resolve()
            : newBusinessNewsPass({ query: sql, businessName: (org) => companyName(sql, org, secret), postNote: roomDeps.postNote })
                .then((n) => n && logger.info("new business: its owner was told", { messages: n }))
                .catch((error) => logger.error("telling about a new business failed", error)),
        );
        setTimeout(() => void newsOnce(), 60_000).unref();
        setInterval(() => void newsOnce(), NEW_BUSINESS_NEWS_EVERY_MS).unref();
        // A card in work that a chief of staff passed on also stands in that one's chat, and what a company's chief of staff asks
        // its owner in their senior chief of staff's (relayed-asks.ts, patch 0175).
        const relaySys = <T>(fn: () => Promise<T>) => runAsSystem("sticks relayed cards", fn);
        const relayDeps: RelayDeps = {
          ...askerDeps,
          query: sql,
          waiting: (userId) => relaySys(() => waitingRows(handles.prisma, userId)),
          blocksOf: (id) =>
            relaySys(async () => {
              const at = await handles.prisma.message.findUnique({ where: { id }, select: { thread: { select: { spaceId: true } } } });
              if (!at) return undefined;
              // Just after a start the space's keys are not in memory yet.
              await contentEncryptionOf(handles.prisma)?.ring.all(at.thread.spaceId);
              const m = await handles.prisma.message.findUnique({ where: { id } });
              return m ? storedMessageBlocks(m as never) : undefined;
            }),
          businessName: (org) => companyName(sql, org, secret),
          postCard: (senior, blocks, task) => relaySys(() => store.postBlocks(senior, blocks, task)),
          postNote: roomDeps.postNote,
          closeAsk: (a) => relaySys(() => store.closeAsk(a)),
          answer: (input) =>
            relaySys(async () => {
              const given = await answerRunInput(handles.prisma, input, realtime);
              if (given) await handles.jobs.enqueue(runContinueJob(input.runId));
              return given;
            }),
        };
        relaySoon = () => void setTimeout(() => void relayOnce(), 1_500).unref();
        askAnswerHooks.push((input) => answerRelayed(relayDeps, input));
        pressOnlyCards.push((runId) => isRelayed(sql, runId));
        sticksWaitNotice.stands = (wait) => standsWith(relayDeps, wait);
        sticksRunNotes.push((r) => relayNote(relayDeps, r));
        const relayOnce = once(() =>
          drainFlag.draining
            ? Promise.resolve()
            : relayPass(relayDeps)
                .then((n) => (n.copied || n.closed) && logger.info("cards in a chief of staff's chat", n))
                .catch((error) => logger.error("bringing cards to a chief of staff failed", error)),
        );
        // Answered where it was asked: its copies close at once, not at the next look. First in line, because it takes no answer.
        askAnswerHooks.unshift(async (input) => {
          if (await hasCopies(sql, input.messageId).catch(() => false)) relaySoon();
          return false;
        });
        setTimeout(() => void relayOnce(), 45_000).unref();
        setInterval(() => void relayOnce(), RELAY_EVERY_MS).unref();
      }
      // What a new Stick may open (record-access.ts, queue item 332): the owner's yes on the setup screen, or on a card in
      // the Stick's own chat. The minute pass also makes a new Stick's account, so the card is not a quarter hour late.
      if (accessApproval) {
        const accessSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks record access", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        const planOf = async (site: string | undefined) => {
          const plan = await readSitePlan(sql, site ?? "");
          return (plugin: string) => pluginAllowed(plan, plugin);
        };
        const accessDeps: AccessDeps = {
          query: sql,
          secret,
          allowed: async (stick) => planOf(await pulsarSiteForStick(sql, stick)),
          postAsk: (stick, text, detail) => accessSys(() => store.postAsk(stick, text, detail, undefined, { actions: ACCESS_ACTIONS, task: ACCESS_TASK, json: true })),
          postNote: (stick, text) => accessSys(() => store.postNote(stick, text)),
          closeAsk: (a) => accessSys(() => store.closeAsk(a)),
          log: (msg, f) => logger.info(msg, f as never),
        };
        askAnswerHooks.push((input) => answerAccessCard(accessDeps, input));
        const accessLook = once(() =>
          ensureAccounts()
            .then(() => accessPass(accessDeps))
            .catch((error) => logger.error("record access pass failed", error)),
        );
        setTimeout(() => void accessLook(), 45_000).unref();
        setInterval(() => void accessLook(), ACCESS_EVERY_MS).unref();
        // The app's setup screen: GET ?job=<title> lists what a Stick hired for that job would open and whether the
        // person may say yes; POST /allow {bot, access} is the owner's yes for the Stick they just hired there.
        const person = async (c: { req: { raw: Request } }) => {
          const raw = sessionTokenFrom(c.req.raw.headers);
          return raw ? signedPersonOf(sql, raw) : undefined;
        };
        handles.app.get("/internal/record-access", async (c) => {
          const who = await person(c);
          if (!who) return c.json({ error: "unauthorized" }, 401);
          const site = ((await sql(`SELECT site FROM sticks_tenants WHERE org_id = $1`, [who.org])) as Array<{ site: string }>)[0]?.site;
          const need = jobAccess({ spawnKey: null, description: (c.req.query("job") ?? "").slice(0, 200), parentBotId: null }) ?? {};
          return c.json({ owner: (await ownerName(sql, who.org, who.userId)) !== undefined, access: itemsOf(inPlan(need, await planOf(site))) });
        });
        handles.app.post("/internal/record-access/allow", async (c) => {
          const who = await person(c);
          if (!who) return c.json({ error: "unauthorized" }, 401);
          const body = (await c.req.json().catch(() => ({}))) as { bot?: unknown; access?: unknown };
          const stick = typeof body.bot === "string" ? await stickRef(sql, body.bot, undefined) : undefined;
          if (!stick) return c.json({ error: "not found" }, 404);
          // The owner of that Stick's own business, whichever business the person is looking at.
          const by = await ownerName(sql, stick.org, who.userId);
          if (!by) return c.json({ error: stick.org === who.org ? "owner_only" : "not found" }, stick.org === who.org ? 403 : 404);
          return c.json({ access: itemsOf((await allowAtHire(accessDeps, stick.id, by, readAccess(body.access))) ?? {}) });
        });
      }
      /** Whether a person has a mailbox app connected and the plan has it; undefined when Pulsar does not say. Reads no mail. */
      const mailbox = async (stick: string, userId: string, app: MailApp): Promise<{ call: GatewayCall; connected: boolean | undefined; address?: string } | undefined> => {
        const site = await pulsarSiteForStick(sql, stick);
        if (!pluginAllowed(await readSitePlan(sql, site ?? ""), app) || (app === EMAIL_PLUGIN_NAME && !(await approvedPlugins(sql)).has(app))) return undefined;
        const name = await nameFor(stick, userId);
        const call = name ? await stickGateway(stick, name) : undefined;
        if (!call) return undefined;
        // status, not connection: this never fetches the mailbox token.
        const at = await call(`api.connectors.${app}.status`, {});
        const address = (at as { email?: unknown } | null)?.email;
        return { call, connected: connectedFrom(at), ...(typeof address === "string" ? { address } : {}) };
      };
      // The chief of staff reads every new email in an owner's mailbox when that owner switches it on (mailbox-check.ts,
      // queue item 402), on the app's page of that mailbox.
      {
        const checkSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks mailbox check", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        const checkDeps: CheckDeps = {
          query: sql,
          leads: () => leadSticks(sql),
          connected: async (stick, userId, app) => (await mailbox(stick, userId, app))?.connected,
          timezone: clock,
          wake: wakeRoutine,
          closeAsk: (a) => checkSys(() => store.closeAsk(a)),
        };
        const checkLook = once(() => mailboxPass(checkDeps).catch((error) => logger.error("mailbox check pass failed", error)));
        setTimeout(() => void checkLook(), 75_000).unref();
        setInterval(() => void checkLook(), CHECK_EVERY_MS).unref();
        const person = async (c: { req: { raw: Request } }) => {
          const raw = sessionTokenFrom(c.req.raw.headers);
          return raw ? signedPersonOf(sql, raw) : undefined;
        };
        const mailApp = (value: unknown): MailApp | undefined => MAIL_APPS.find((app) => app === (value ?? "gmail"));
        // The owner's own switch: {available, on}. Only for an owner of the business, for their own mailbox.
        handles.app.get("/internal/mailbox-check", async (c) => {
          const who = await person(c);
          if (!who) return c.json({ error: "unauthorized" }, 401);
          const app = mailApp(c.req.query("app"));
          if (!app) return c.json({ error: "unknown app" }, 400);
          const at = await checkSwitch(checkDeps, who.org, who.userId, app);
          return c.json({ available: at !== undefined, on: at?.on === true });
        });
        handles.app.post("/internal/mailbox-check", async (c) => {
          const who = await person(c);
          if (!who) return c.json({ error: "unauthorized" }, 401);
          const body = (await c.req.json().catch(() => ({}))) as { on?: unknown; app?: unknown };
          const app = mailApp(body.app);
          if (typeof body.on !== "boolean" || !app) return c.json({ error: "on must be true or false" }, 400);
          const done = await setCheck(checkDeps, who.org, who.userId, app, body.on);
          return done ? c.json({ available: true, on: done.on }) : c.json({ error: "not yours to set" }, 403);
        });

        // The emails Sticks wait for (mail-tracking.ts, Ray 2026-12-24: "Yes, build tracking").
        const chatStick = { actions: ASK_ACTIONS, task: ASK_TASK };
        const trackSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks waits for mail", fn);
        const deps: TrackingDeps = {
          query: sql,
          look: async (stick, userId, app, wanted, since, place) => {
            const at = await mailbox(stick, userId, app);
            if (at?.connected !== true) return undefined;
            if (app === "gmail") {
              const connection = await connectionOf("gmail", at.call);
              if (!connection) return undefined;
              const mails = await gmailIncoming({ connection }, { after: since, threads: wanted.conversations, senders: wanted.senders, subjects: wanted.subjects });
              return { found: mails.map((m): Found => ({ id: m.id, from: m.from, sender: m.sender, subject: m.subject, conversation: m.threadId, answers: [], auto: m.auto, bounced: m.bounced, at: m.at })) };
            }
            const got = (await at.call("api.connectors.email.incoming", {
              message_ids: wanted.conversations, senders: wanted.senders, subjects: wanted.subjects,
              // A mailbox seen for the first time only marks where it is now.
              ...(place ? { cursor: place, since: since.toISOString().slice(0, 10) } : wanted.conversations.length + wanted.senders.length + wanted.subjects.length ? { since: since.toISOString().slice(0, 10) } : {}),
            })) as { status?: unknown; message?: unknown; messages?: Array<Record<string, unknown>>; cursor?: Place } | null;
            if (got?.status !== "ok" || !Array.isArray(got.messages)) throw new Error(typeof got?.message === "string" ? got.message : "the mailbox did not answer");
            const word = (v: unknown) => (typeof v === "string" ? v : "");
            return {
              found: got.messages.map((m): Found => {
                const answers = Array.isArray(m.answers) ? m.answers.map(String) : [];
                return { id: word(m.uid), from: word(m.from), sender: word(m.sender), subject: word(m.subject), conversation: answers[0] ?? word(m.message_id), answers, auto: m.auto === true, bounced: m.bounced === true };
              }),
              ...(got.cursor ? { place: got.cursor } : {}),
            };
          },
          mailboxes: async (stick, userId) => {
            const out: Array<{ app: MailApp; address?: string }> = [];
            for (const app of MAIL_APPS) {
              const at = await mailbox(stick, userId, app).catch(() => undefined);
              if (at?.connected === true) out.push({ app, ...(at.address ? { address: at.address } : {}) });
            }
            return out;
          },
          onDuty: (stick, at) => atWork(stick, at),
          start: async (chat, prompt) => startInChat?.(chat, prompt),
          chiefs: () => businessChiefs(sql),
          owners: async (chief) => {
            const people = await ownersOf(sql, chief.org);
            return Promise.all(people.map(async (o) => ({ ...o, pulsar: await nameFor(chief.id, o.userId) })));
          },
          papers: async (chief, owner, since, numbers) => {
            const call = owner.pulsar ? await stickGateway(chief.id, owner.pulsar) : undefined;
            const got = (await call?.("api.erp.by_hand.sent", { ...(since ? { since } : {}), names: numbers })) as Partial<Papers> | null | undefined;
            // A server without that call yet, or an owner who may not see the books: nothing to wait for.
            return got && typeof got.now === "string" && Array.isArray(got.sent) && Array.isArray(got.settled) ? (got as Papers) : undefined;
          },
          postAsk: (stick, text, detail) => trackSys(() => store.postAsk(stick, text, detail, undefined, chatStick)),
          postNote: (stick, text) => trackSys(() => store.postNote(stick, text)),
          closeAsk: (a) => trackSys(() => store.closeAsk(a)),
          log: (what, facts) => logger.warn(`mail tracking: ${what}`, facts),
        };
        tracking = deps;
        askAnswerHooks.push((input) => answerWaitCard(deps, input));
        const look = once(() => trackingPass(deps, new Date(), clock).then(() => undefined, (error) => logger.error("mail tracking pass failed", error)));
        setTimeout(() => void look(), 90_000).unref();
        setInterval(() => void look(), MAIL_LOOK_EVERY_MS).unref();
        // A look now instead of within five minutes, for whoever keeps this server.
        handles.app.post(`${TRACKING_PATH}/look`, async (c) => {
          if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
          return c.json(await trackingPass(deps, new Date(), clock));
        });
        // What the Sticks wait for in this person's own mailbox, and taking one off (the app's page of that mailbox).
        handles.app.get(TRACKING_PATH, async (c) => {
          const who = await person(c);
          if (!who) return c.json({ error: "unauthorized" }, 401);
          return c.json({ waiting: await trackedFor(sql, who.org, who.userId, c.req.query("app")) });
        });
        handles.app.post(TRACKING_PATH, async (c) => {
          const who = await person(c);
          if (!who) return c.json({ error: "unauthorized" }, 401);
          const { stop } = (await c.req.json().catch(() => ({}))) as { stop?: unknown };
          if (typeof stop !== "string" || !stop) return c.json({ error: "stop must name one" }, 400);
          return (await stopFor(deps, who.org, who.userId, stop)) ? c.json({ ok: true }) : c.json({ error: "not yours to stop" }, 404);
        });
      }
      // Routine watches may check plugin tools (patch 0059): read-only ones only, as the routine's Stick for its user,
      // within the tenant's plan. The lead Stick's inbox watch uses gmail_search this way.
      const EMAIL_WATCH = "email_search";
      watchToolProviders.push({
        has: (tool) => PLUGIN_TOOL_INDEX.has(tool) || tool === EMAIL_WATCH,
        readOnly: (tool) => {
          if (tool === EMAIL_WATCH) return true;
          const hit = PLUGIN_TOOL_INDEX.get(tool);
          return hit ? !hit.tool.write : undefined;
        },
        run: async (tool, args, routine) => {
          const plugin = tool === EMAIL_WATCH ? EMAIL_PLUGIN_NAME : PLUGIN_TOOL_INDEX.get(tool)?.plugin;
          if (!plugin) throw new Error(`unknown tool ${tool}`);
          const site = await pulsarSiteForStick(sql, routine.botId);
          if (!site && (await hasSharedTenants(sql))) throw new Error("This Stick's tenant is not known on this docker");
          if (!pluginAllowed(await readSitePlan(sql, site ?? ""), plugin)) throw new Error(planRefusal(plugin));
          if (tool === EMAIL_WATCH && !(await approvedPlugins(sql)).has(plugin)) throw new Error("The email plugin is not switched on for this company");
          // A check of an owner's mailbox runs in that owner's name, and only while they allow it (mailbox-check.ts).
          const who = await madeFor(routine.botId, { userId: routine.userId, routineId: routine.id });
          const call = await stickGateway(routine.botId, who?.covers(tool) ? who.name : undefined);
          if (!call) throw new Error("This Stick has no Pulsar account yet");
          if (tool !== EMAIL_WATCH) return runPluginTool(tool, args, call);
          const q = new URLSearchParams(Object.entries((args ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
          const { cmd, payload } = emailGatewayRequest("search", "GET", q, {});
          const got = (await call(cmd, payload)) as { status?: unknown; message?: unknown } | null;
          if (got?.status !== "ok") throw new Error(typeof got?.message === "string" ? got.message : "the mailbox did not answer");
          return got;
        },
      });
      // The business's VAT number after onboarding (company-vat.ts, queue item 248): the chief of staff only, with the
      // person who asked; the business's site checks that person is its owner.
      handles.app.post(VAT_NUMBER_PATH, async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const site = await pulsarSiteForStick(sql, stick);
        if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const r = await setVatNumber({ isChief: (s) => isChiefOfStaff(sql, s), gateway: stickGateway }, stick, c.req.header("x-sticks-requested-by"), body);
        return c.json(r.body, r.status);
      });
      // What people typed in a chat of a Stick lately, newest first.
      const typed = async (threadId: string, botId: string) =>
        (await runAsSystem("sticks typed here", () =>
          handles.prisma.message.findMany({ where: { threadId, thread: { botId }, role: "user", authorUserId: { not: null } }, orderBy: { seq: "desc" }, take: 30, select: { blocks: true } }),
        )).map((m) => blocksText(m.blocks));
      // The number a business's first quote or invoice gets (first-number.ts, patch 0129), as the person typed it here.
      handles.app.post(FIRST_NUMBER_PATH, async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const site = await pulsarSiteForStick(sql, stick);
        if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const r = await setFirstNumber({ typed, gateway: stickGateway }, stick, c.req.header("x-sticks-thread") ?? "", c.req.header("x-sticks-requested-by"), body);
        return c.json(r.body, r.status);
      });
      // The business's own website, app and phone number (business-details.ts, patch 0173), as the person typed them here.
      handles.app.post(BUSINESS_DETAILS_PATH, async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const site = await pulsarSiteForStick(sql, stick);
        if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const r = await saveBusinessDetails({ typed, gateway: stickGateway, changed: businessDetails.changed }, stick, c.req.header("x-sticks-thread") ?? "", c.req.header("x-sticks-requested-by"), body);
        return c.json(r.body, r.status);
      });
      // The lists of another system that the business brings along (bring-over.ts, patch 0145).
      handles.app.post(BRING_OVER_PATH, async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const site = await pulsarSiteForStick(sql, stick);
        if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const r = await bringOver({ gateway: stickGateway, readFile: (s, path) => readOnComputer(s)(path) }, stick, c.req.header("x-sticks-requested-by"), body);
        if (r.status === 200) bringOverAsk.done(stick);
        return c.json(r.body, r.status);
      });
      // The onboarding questions in the chief of staff's own chat (plan-answers.ts): only for the owner who asked.
      for (const [path, action] of [[PLAN_QUESTIONS_PATH, "questions"], [PLAN_SAVE_PATH, "save"]] as const) {
        handles.app.post(path, async (c) => {
          if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
          const stick = c.req.header("x-sticks-stick") ?? "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
          const site = await pulsarSiteForStick(sql, stick);
          if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
          const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
          const r = await planAnswersCall({ isTop: (s) => mayEditPlan(sql, s), gateway: stickGateway }, action, stick, c.req.header("x-sticks-requested-by"), body);
          return c.json(r.body, r.status);
        });
      }
      // The messages a business sends its customers by itself (automations.ts): the chief of staff only, for the owner.
      for (const action of AUTOMATION_ACTIONS) {
        handles.app.post(`${AUTOMATIONS_PATH}/${action}`, async (c) => {
          if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
          const stick = c.req.header("x-sticks-stick") ?? "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
          const site = await pulsarSiteForStick(sql, stick);
          if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
          const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
          const r = await automationsCall(automationsDeps(sql, stickGateway), action, stick, c.req.header("x-sticks-requested-by"), body);
          return c.json(r.body, r.status);
        });
      }
      // Pulsar wakes a Stick for one letter to a customer (wakes.ts, queue item 492): the Stick hands it in, the owner
      // reads it on a card and answers there, and Pulsar sends it.
      {
        const wakeSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks wakes", fn);
        const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
        const duties = new DutyStore(sql);
        const wakeDeps: WakeDeps = {
          query: sql,
          isOwner: async (org, userId) => (await ownerName(sql, org, userId)) !== undefined,
          held: (org) => drainFlag.draining || claudeStatus.down || drainingOrgs.has(org),
          duty: async (stick) => dutyState(await duties.get(stick), new Date()),
          hasAccount: async (stick) => (await stickGateway(stick, undefined)) !== undefined,
          ...(accessApproval ? { maySee: (stick: string, doctype: string) => maySee(sql, stick, doctype) } : {}),
          startStick: (stick, prompt) => wakeSys(() => store.startStick(stick, prompt)),
        };
        const cardDeps: CardDeps = {
          query: sql,
          gateway: stickGateway,
          postAsk: (stick, question, email) => wakeSys(() => store.postAsk(stick, question, "", undefined, { actions: LETTER_ACTIONS, task: LETTER_TASK, email })),
          postNote: (stick, text) => wakeSys(() => store.postNote(stick, text)),
          closeAsk: (a) => wakeSys(() => store.closeAsk(a)),
          personName: nameFor,
        };
        askAnswerHooks.push((input) => answerLetter(cardDeps, input));
        handles.app.post(WAKES_PATH, async (c) => {
          if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
          const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
          const site = typeof body.site === "string" ? body.site.trim() : "";
          const tenant = site ? (knownTenant(site) ?? (await tenantBySite(sql, site))) : undefined;
          if (!tenant) return c.json({ error: "unknown site" }, 404);
          const wake = readWake(body);
          if (!wake) return c.json({ error: "not a wake" }, 400);
          await duties.ensure();
          return c.json(await wakeStick(wakeDeps, tenant.orgId, wake));
        });
        handles.app.post(DRAFTS_PATH, async (c) => {
          if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
          const stick = c.req.header("x-sticks-stick") ?? "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
          const site = await pulsarSiteForStick(sql, stick);
          if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
          const r = await handInDraft(cardDeps, stick, (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
          return c.json(r.body, r.status);
        });
      }
      handles.app.post("/internal/plugin-tools/:tool", async (c) => {
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        const stick = c.req.header("x-sticks-stick") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
        const hit = PLUGIN_TOOL_INDEX.get(c.req.param("tool"));
        if (!hit) return c.json({ error: "unknown tool" }, 404);
        const requestedBy = c.req.header("x-sticks-requested-by");
        const site = await pulsarSiteForStick(sql, stick);
        if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
        const plan = await readSitePlan(sql, site ?? "");
        if (!pluginAllowed(plan, hit.plugin)) return c.json({ error: planRefusal(hit.plugin) }, 403);
        const call = await stickGateway(stick, requestedBy);
        if (!call) return c.json({ error: "This Stick has no Pulsar account yet" }, 503);
        try {
          const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
          const at = { thread: c.req.header("x-sticks-thread") ?? "", run: c.req.header("x-sticks-run") ?? "" };
          return c.json(await runPluginTool(hit.tool.name, body, call, { openFile: openFileFor(stick, site, plan), picture: async (id) => readChatPicture(pictures, { stick, threads: await chatsOf(at), id }) }));
        } catch (error) {
          if (error instanceof PluginToolError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
      // A person's own Pulsar calls (person-gateway.ts): the app's SDKs call the one gateway here, with their token.
      handles.app.all(PERSON_GATEWAY_PATH, (c) =>
        personGateway(c.req.raw, {
          query: sql,
          pulsarUrl,
          siteForSession: (raw) => pulsarSiteForSession(sql, raw),
          sharedTenants: () => hasSharedTenants(sql),
          platformCaller: (raw) => platformCallerOf(sql, raw),
          fetchForSite: (site, host) => fetchForSite(site, undefined, host),
        }),
      );
      handles.app.all("/internal/pulsar/:area/:op", async (c) => {
        // Only Stick runs call this (engine secret). A person's session is refused: the Stick and requester headers
        // would be forgeable, and any member could write to Pulsar as any Stick account.
        if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
        try {
          const body = c.req.method === "GET" ? {} : ((await c.req.json().catch(() => ({}))) as Record<string, unknown>);
          let r = pulsarRequest(c.req.param("area"), c.req.param("op"), new URL(c.req.url).searchParams, body);
          const stick = c.req.header("x-sticks-stick") ?? "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
          const requestedBy = c.req.header("x-sticks-requested-by");
          // The Stick's token is kept (sealed) by the account setup below; a file secret still works for images
          // that ship one.
          let token = await stickToken(sql, stick, secret);
          if (!token) {
            try {
              token = readSecret(`pulsar_token_${stick}`, dir);
            } catch {
              return c.json({ error: "This Stick has no Pulsar account yet" }, 503);
            }
          }
          // One Pulsar serves every tenant's site and picks it by Host (pulsar-site-fetch.ts). On a docker with
          // registered tenants, a Stick with no tenant is refused rather than sent to a default site.
          const site = await pulsarSiteForStick(sql, stick);
          if (!site && (await hasSharedTenants(sql))) return c.json({ error: "This Stick's tenant is not known on this docker" }, 503);
          // Plan gating (Ray 12-04): a plugin the tenant's plan switches off is refused here, whatever the Stick tries.
          // The Plan On A Page is in every plan; only the top Stick changes it (plan-editor.ts).
          if (c.req.param("area") === PLAN_AREA) {
            if (!PLAN_READ_OPS.includes(c.req.param("op")) && !(await mayEditPlan(sql, stick))) return c.json({ error: NOT_PLAN_EDITOR }, 403);
          } else if (!PULSAR_GATED_AREAS.has(c.req.param("area")) && !pluginAllowed(await readSitePlan(sql, site ?? ""), pluginName(c.req.param("area")))) return c.json({ error: planRefusal(pluginName(c.req.param("area"))) }, 403);
          // A new Stick opens only what its owner said yes to (record-access.ts); Pulsar holds the same rights.
          if (accessApproval) {
            // Pulsar reads documents for whoever may change invoices (core parsers_api.py): the owner's yes to that.
            const doctype = c.req.param("area") === DOCUMENTS_AREA ? "Purchase Invoice" : c.req.method === "GET" ? new URL(c.req.url).searchParams.get("doctype") : body.doctype;
            const verdict = await mayOpen(sql, stick, String(doctype ?? ""), c.req.param("op"));
            if (!verdict.ok) return c.json({ error: verdict.message }, 403);
          }
          // One home per job: our own area is paused when the company picked another app for its job (HubSpot as CRM).
          const homeCall = appGateway ? await appGateway(stick, requestedBy || undefined).catch(() => undefined) : undefined;
          if (homeCall && (await pausedProviders(site ?? stick, homeCall)).includes(pluginName(c.req.param("area")))) {
            return c.json({ error: "This part is paused: the company uses another app for this job." }, 409);
          }
          // The first quote or invoice waits until whoever runs the business chose its number (first-number.ts).
          const paper = c.req.param("op") === "create" ? paperOf(body.doctype) : undefined;
          if (paper) {
            const call = await stickGateway(stick, requestedBy);
            if (call && (await stillOpen(call)).includes(paper)) return c.json({ error: firstNumberRefusal(paper) }, 409);
          }
          if (c.req.param("area") === DOCUMENTS_AREA && c.req.param("op") === "parse") {
            r = pulsarRequest(DOCUMENTS_AREA, "parse", new URLSearchParams(), await withDocument(body, readOnComputer(stick)));
          }
          const res = await fetchForSite(site)(`${pulsarUrl}${r.path}`, {
            method: r.method,
            headers: {
              authorization: `token ${token}`,
              ...requesterHeaders(secret, stick, requestedBy),
              ...(r.body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
          });
          // Small-model harness (harness.ts): Pulsar's fix-it errors go back with the tries left, and a write Pulsar
          // did not confirm is answered as not done.
          const text = await res.text();
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          const tool = `${c.req.param("area")}/${c.req.param("op")}`;
          const thread = (c.req.header("x-sticks-thread") ?? "").slice(0, 64);
          const tryKey = fixTries.key(stick, thread, tool);
          const invalid = res.status === 417 ? validationIn(parsed) : undefined;
          // The step in the card's words: what it did to which record (the same fields pulsarRequest read).
          const op = c.req.param("op");
          const readOp = op === "find" || op === "get";
          const q = new URL(c.req.url).searchParams;
          const stepOf = (tries: number): Omit<StuckStep, "why"> => ({
            op,
            doctype: String((readOp ? q.get("doctype") : body.doctype) ?? ""),
            name: String((op === "get" ? q.get("name") : body.name) ?? ""),
            tries,
          });
          if (invalid) {
            const tries = fixTries.fail(tryKey);
            const profile = await profileOfThread(thread);
            let reply = fixItReply(invalid, tries, profile.fixTries);
            void recordHarness({ kind: "tool_failure", stick, thread, tool, reason: `${invalid.kind ?? "validation"}: ${invalid.field ?? ""}`, detail: { tries, profile: profile.name } });
            hardSteps.mark(thread, stick, `Pulsar refused ${tool}`, profile.hardStepThinking);
            if (reply.body.tries_left === 0) {
              void recordHarness({ kind: "would_escalate", stick, thread, tool, reason: "retry cap on invalid input", shadow: true, detail: { tries, profile: profile.name } });
              if (await raiseStuck(stick, thread, tool, { ...stepOf(tries), why: "refused", validation: invalid })) reply = fixItReply(invalid, tries, profile.fixTries, true);
            }
            return c.json(reply.body, reply.status as 422);
          }
          if (res.ok) {
            fixTries.clear(tryKey);
            const verified = verifiedIn(parsed);
            if (verified && !verified.ok) {
              void recordHarness({ kind: "unverified_write", stick, thread, tool, reason: (verified.mismatches ?? []).map((m) => m.field).join(",") || "not confirmed" });
              void recordHarness({ kind: "would_escalate", stick, thread, tool, reason: "failed read-back", shadow: true });
              const profile = await profileOfThread(thread);
              hardSteps.mark(thread, stick, `Pulsar saved ${tool} differently`, profile.hardStepThinking);
              // A write saved differently past the profile's fix-it tries is a give-up too: stop, and post the card.
              const saved = fixTries.fail(savedKey(stick, thread, tool));
              const gaveUp = triesLeft(saved, profile.fixTries) === 0;
              const cardUp = gaveUp && (await raiseStuck(stick, thread, tool, { ...stepOf(saved), why: "saved_differently", mismatches: verified.mismatches }));
              const reply = unverifiedReply(parsed as Record<string, unknown>, verified, gaveUp ? { tries: saved, cardUp } : undefined);
              return c.json(reply.body, reply.status as 409);
            }
            if (verified) fixTries.clear(savedKey(stick, thread, tool));
          }
          if (!res.ok && res.status !== 404) {
            const said = (parsed as { error?: unknown; message?: unknown } | undefined) ?? {};
            const raw = said.error ?? said.message ?? (text.slice(0, 300) || `HTTP ${res.status}`);
            const why = typeof raw === "string" ? raw : JSON.stringify(raw).slice(0, 300);
            return c.json({ error: `${why} ${STUCK_TELL}` }, res.status as 403);
          }
          if (res.ok && c.req.param("area") === DOCUMENTS_AREA && parsed && typeof parsed === "object") {
            return c.json({ ...parsed, message: documentAnswer((parsed as { message?: unknown }).message, body.start_row ?? q.get("start_row")) });
          }
          // Records without what says nothing, as many whole ones as fit, and whether there are more (record-answers.ts).
          if (res.ok && parsed && op === "find") return c.json(foundAnswer(parsed, findPage(q).start, findPage(q).limit) as object);
          if (res.ok && parsed && op === "get") return c.json(gotAnswer(parsed) as object);
          return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
        } catch (error) {
          if (error instanceof PulsarProxyError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
    }
  }

  // Stick tools (stick-tools.ts, patch 0027): the built-in plugins reach Stick runs as built-in tools. The run sends
  // its own Stick, chat and requester with the engine secret; the call runs on the plugin's own route in-process.
  /** A helper has a chat of its own that nobody reads: what it waits for belongs in the chat of the Stick that sent it. */
  const stickChatOf = async (runId: string, threadId: string): Promise<{ thread: string; run: string }> => {
    let at = { thread: threadId, run: runId };
    for (let step = 0; step < 4; step++) {
      const [up] = (await sql(`SELECT f.id, f."threadId" AS thread FROM runs r JOIN runs f ON f.id = r."delegatedFromRunId" AND f."botId" = r."botId" WHERE r.id = $1`, [at.run])) as Array<{ id: string; thread: string }>;
      if (!up) break;
      at = { thread: up.thread, run: up.id };
    }
    return at;
  };
  /** The chat a step is done in, and for a helper the chat of the Stick that sent it: where its pictures stand. */
  const chatsOf = async (at: { thread: string; run: string }) => [at.thread, (await stickChatOf(at.run, at.thread)).thread];
  /** Projects that a person tells a Stick to put away or to delete (project-clearing.ts): the side door of its business. */
  const clearing: ClearingDeps = {
    pulsar: async (stick, body) => {
      const secret = engineSecretFrom(dir);
      const org = await orgOfStick(sql, stick);
      const target = secret && org ? await targetForOrg(sql, org) : undefined;
      return target && secret ? pulsarCall(target, "/projects/asked", secret, body) : undefined;
    },
  };
  for (const [path, tool] of [[ARCHIVE_PROJECT_PATH, ARCHIVE_PROJECT_TOOL], [DELETE_PROJECT_PATH, DELETE_PROJECT_TOOL]] as const) {
    handles.app.post(path, async (c) => {
      const secret = engineSecretFrom(dir);
      if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
      const stick = c.req.header("x-sticks-stick") ?? "";
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
      const r = await clearProjects(clearing, stick, c.req.header("x-sticks-requested-by"), tool, (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
      return c.json(r.body, r.status);
    });
  }
  // A quote or an invoice that a Stick sends as its PDF (send-paper.ts, patch 0158).
  const papers: SendPaperDeps = { gateway: async (stick, who) => appGateway?.(stick, who) };
  handles.app.post(SEND_PAPER_PATH, async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const stick = c.req.header("x-sticks-stick") ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
    const r = await sendPaper(papers, stick, c.req.header("x-sticks-requested-by"), (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
    return c.json(r.body, r.status);
  });
  // Products that a Stick adds or changes (save-products.ts, patch 0161).
  const goods: SaveProductsDeps = {
    gateway: papers.gateway,
    maySee: async (stick) => (accessApproval ? mayOpen(sql, stick, "Item", "get") : { ok: true }),
  };
  handles.app.post(SAVE_PRODUCTS_PATH, async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const stick = c.req.header("x-sticks-stick") ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
    const r = await saveProducts(goods, stick, c.req.header("x-sticks-requested-by"), (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
    return c.json(r.body, r.status);
  });
  // A sale that a person tells a Stick, with its money (record-sale.ts, patch 0162).
  const sales: RecordSaleDeps = {
    gateway: papers.gateway,
    maySee: async (stick) => (accessApproval ? mayOpen(sql, stick, "Sales Invoice", "get") : { ok: true }),
  };
  handles.app.post(RECORD_SALE_PATH, async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const stick = c.req.header("x-sticks-stick") ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
    const r = await recordSale(sales, stick, c.req.header("x-sticks-requested-by"), (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
    return c.json(r.body, r.status);
  });
  // A message that writes one out, and a product or a sale that can't be saved as it is asked, are turned back before anybody is asked.
  const writesOne = paperGuard(papers.gateway);
  sticksBeforeAsk.refuse = async (asked) => {
    if (aboutProducts(asked.tool, asked.args)) {
      const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
      return productsGuard(goods, { stick: asked.stick, tool: asked.tool, args: asked.args, requestedBy: who?.covers(SAVE_PRODUCTS_TOOL) ? who.name : undefined });
    }
    if (asked.tool === RECORD_SALE_TOOL) {
      const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
      return saleGuard(sales, { stick: asked.stick, args: asked.args, requestedBy: who?.covers(RECORD_SALE_TOOL) ? who.name : undefined });
    }
    if (!writtenOut(asked.tool, asked.args)) return undefined; // nearly every step
    const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
    return writesOne({ stick: asked.stick, thread: asked.thread, tool: asked.tool, args: asked.args, requestedBy: who?.covers(SEND_PAPER_TOOL) ? who.name : undefined });
  };
  // A teammate's setup is read without a yes for the owner who asked, and a card that waits isn't sent again (patch 0168).
  sticksBeforeAsk.ownTeam = (look) => readsOwnTeam({ query: sql, asker: (stick, run, someoneElse) => askerOfRun(askerDeps, stick, run, someoneElse) }, look);
  sticksBeforeAsk.waits = async (asked) => {
    const waits = await cardWaits(openCardDeps, asked);
    // A card may have been closed for this one: its copy in a chief's chat goes too (relayed-asks.ts).
    if ((waits && "replaced" in waits) || asked.kind === "set_child_instructions") relaySoon();
    return waits;
  };
  // One yes changes its job too, the platform's own lines stay, and who made the change says that it is done (patch 0174).
  sticksTeammateJob.keep = keepPlatformLines;
  sticksTeammateJob.own = ownWordsMark;
  sticksTeammateJob.job = async ({ botId, said }) => newJob((await jobOf(sql, botId)) ?? { spawnKey: null, description: null }, said);
  sticksTeammateJob.changed = async (done) => {
    await closeOthersOn(openCardDeps, done.botId).catch((error) => logger.error("the other cards for a change could not be closed", error));
    relaySoon();
    return afterChange(async (only) => {
      const secret = engineSecretFrom(dir);
      if (secret) await ensureRoleTraining(sql, secret, { only, earlier: true, log: (msg, f) => logger.info(msg, f as never) });
    }, done);
  };
  const pictures: PictureDeps = { prisma: handles.prisma, artifacts: handles.artifacts, asSystem: (fn) => runAsSystem("a picture in a Stick's chat", fn) };
  // What a Stick's question is for, in plain words (ask-words.ts, patch 0094, queue item 759). A record it names is read
  // with the Stick's own reading tools, as the person who asked, so the question shows nothing they couldn't see.
  const readFor =
    (asked: { stick: string; thread: string; run: string; someoneElse: boolean }): Look =>
    async (tool, args) => {
      if (tool === "own_emails") {
        const ids = args.ids as string[];
        return runAsSystem("ask words: a Stick's own emails", async () =>
          (await handles.prisma.botEmailMessage.findMany({ where: { id: { in: ids }, botId: asked.stick }, select: { subject: true, fromAddress: true } })).map((m) => ({ subject: m.subject, from: m.fromAddress })),
        );
      }
      // A picture that would go out with the step: only one that stands in this chat.
      if (tool === "chat_picture") return pictureInChat(pictures, { stick: asked.stick, threads: await chatsOf(asked), id: args.id });
      // What a teammate does now, for the card that changes it.
      if (tool === "teammate_brief") return teammateBrief(sql, asked.stick, args.id);
      // What a delete would take along: read with the right of the person who asked, and nothing is changed by it.
      if (tool === "projects_look") {
        const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
        return lookAtProjects(clearing, asked.stick, who?.covers(DELETE_PROJECT_TOOL) ? who.name : undefined, args.projects);
      }
      // Whom a quote or an invoice would go to, and for how much: read with the same right, and nothing is sent by it.
      if (tool === "paper_look") {
        const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
        return lookAtPaper(papers, asked.stick, who?.covers(SEND_PAPER_TOOL) ? who.name : undefined, args);
      }
      // What products would be called and cost, and what they do now: read with the same right, and nothing is saved by it.
      if (tool === "products_look") {
        const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
        return lookAtProducts(goods, asked.stick, who?.covers(SAVE_PRODUCTS_TOOL) ? who.name : undefined, args);
      }
      // What a sale would be in the books, and the one it corrects or takes back: worked out with the same right, and nothing of it stays.
      if (tool === "sale_look") {
        const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
        return lookAtSale(sales, asked.stick, who?.covers(RECORD_SALE_TOOL) ? who.name : undefined, args);
      }
      const secret = engineSecretFrom(dir);
      if (!secret) return undefined;
      const r = stickToolRequest(tool, args, { stickId: asked.stick, threadId: asked.thread }, await approvedPlugins(sql));
      const who = await askerFor(asked.stick, asked.run, asked.someoneElse);
      const requestedBy = who?.covers(tool) ? who.name : undefined;
      const res = await handles.app.request(r.path, {
        method: r.method,
        headers: {
          authorization: `Bearer ${secret}`,
          "x-sticks-stick": asked.stick,
          "x-sticks-run": asked.run,
          "x-sticks-thread": asked.thread,
          ...(requestedBy ? { "x-sticks-requested-by": requestedBy } : {}),
          ...(r.body ? { "content-type": "application/json" } : {}),
        },
        ...(r.body ? { body: JSON.stringify(r.body) } : {}),
      });
      return res.ok ? await res.json() : undefined;
    };
  sticksAskWords.write = (asked) => askWords(asked, readFor(asked));
  // A file that nobody sent, on a web page (patch 0155) or in a repository, is opened like one from an email: in the
  // sandbox, in its business's turn, and not kept (open-file.ts).
  const openFoundFile = async (stick: string, file: AttachedFile) => {
    const site = await pulsarSiteForStick(sql, stick);
    const { features } = await readSitePlan(sql, site ?? "");
    return openAttachedFile(file, {
      stick,
      job: { tenant: site ?? `stick:${stick}`, plan: features.operator || features.assign_people ? "team" : "standard" },
      helper: helperFromEnv(env),
    });
  };
  sticksWebFiles.open = (stick, file) => openFoundFile(stick, { ...file, from: "web" });
  handles.app.post("/internal/stick-tools/call", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { stick_id?: unknown; thread_id?: unknown; run_id?: unknown; someone_else?: unknown; tool?: unknown; args?: unknown };
    const stickId = typeof body.stick_id === "string" ? body.stick_id : "";
    const threadId = typeof body.thread_id === "string" ? body.thread_id : "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stickId) || !threadId) return c.json({ error: "stick_id and thread_id are required" }, 400);
    const owns = (await sql(`SELECT 1 FROM threads WHERE id = $1 AND "botId" = $2`, [threadId, stickId])) as unknown[];
    if (!owns.length) return c.json({ error: "this chat is not this Stick's" }, 403);
    try {
      // Tool facts (tool-facts.ts): a read that fans out past the job size needs an OK on the cost before it runs.
      {
        const tool = String(body.tool ?? "");
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
        const m = await runAsSystem("tool facts: latest user task", () =>
          handles.prisma.message.findFirst({ where: { threadId, role: "user" }, orderBy: { seq: "desc" }, select: { blocks: true } }),
        );
        const randPerCall = Number(env.STICKS_RAND_PER_CALL);
        const est = m ? estimate(blocksText(m.blocks), tool, args, Number.isFinite(randPerCall) && randPerCall > 0 ? randPerCall : undefined) : undefined;
        if (est?.big) {
          const space = ((await sql(`SELECT "spaceId" FROM bots WHERE id = $1`, [stickId])) as { spaceId?: string }[])[0]?.spaceId ?? "";
          const op = space ? await readOperator(sql, space).catch(() => undefined) : undefined;
          const operator = !!op && op.botId === stickId;
          const limits = operator ? await readLimits(sql, space).catch(() => ({})) : {};
          const allowedCard = await hasAllowedJobCard(sql, threadId).catch(() => false);
          const decision = jobApproval(est, { operator, buyLimit: (limits as { buy?: number }).buy, allowedCard });
          await sql(HARNESS_EVENTS_TABLE_SQL, []);
          void safeRecorder(sql)({ kind: "big_job", stick: stickId, thread: threadId, tool, reason: decision.ok ? `allowed by ${decision.by}` : `asking ${decision.ask}`, detail: { ...est } });
          if (!decision.ok) {
            const asked = (await askerFor(stickId, body.run_id, body.someone_else !== false))?.covers(CREDITS_LOOK_TOOL) === true;
            return c.json({ error: decision.reply + (await creditsLook.bigJobWords(stickId, threadId, est.calls, asked)), estimate: est }, 409);
          }
        }
      }
      const r = stickToolRequest(String(body.tool ?? ""), body.args, { stickId, threadId }, await approvedPlugins(sql));
      // A yes counts for the record as the card showed it (as-shown.ts, queue item 760).
      {
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
        const run = typeof body.run_id === "string" ? body.run_id : "";
        const changed = await changedSinceAsked(
          {
            chat: () =>
              runAsSystem("as shown: this run's cards", async () =>
                (await handles.prisma.message.findMany({ where: { threadId, runId: run, role: "bot" }, orderBy: { seq: "desc" }, select: { blocks: true } })).map((m) => m.blocks),
              ),
            look: readFor({ stick: stickId, thread: threadId, run, someoneElse: body.someone_else !== false }),
          },
          { stick: stickId, thread: threadId, run, tool: String(body.tool ?? ""), args },
        );
        if (changed) return c.json({ error: changed }, 409);
      }
      // Second look (second-look.ts): a step that cannot be undone or moves money is checked against what the
      // person asked before it runs; a held step is not run, and the run's next model call thinks harder.
      {
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
        const look = await secondLook(secondLookDeps, { stick: stickId, thread: threadId, tool: String(body.tool ?? ""), args });
        if (!look.ok) return c.json({ error: look.reply }, 409);
      }
      const who = await askerFor(stickId, body.run_id, body.someone_else !== false);
      const tool = String(body.tool ?? "");
      const requestedBy = who?.covers(tool) ? who.name : undefined;
      const runId = typeof body.run_id === "string" ? body.run_id : "";
      // The engine's own list, kept with the run that asks (mail-tracking.ts), so it is answered here.
      if (tool === "track_email") {
        if (!tracking) return c.json({ error: "Emails can't be waited for on this server. Nothing was set up." }, 503);
        const chat = await stickChatOf(runId, threadId);
        const r = await trackTool(tracking, { stick: stickId, ...chat, user: requestedBy ? who!.userId : undefined }, (body.args ?? {}) as Record<string, unknown>);
        return c.json(r.status === 200 ? { result: r.body } : { error: r.body.error }, r.status);
      }
      // A code job starts and ends with the run that asks (code-jobs.ts), so both are answered here too.
      if (CODE_JOB_TOOL_NAMES.includes(tool)) {
        if (!codeJobs) return c.json({ error: "GitHub is not set up on this server. Nothing was done." }, 503);
        const args = (r.body ?? {}) as Record<string, unknown>;
        try {
          if (tool === "github_finish_code_job") return c.json({ result: await codeJobs.finish(stickId, args) });
          const asker = body.someone_else !== false ? undefined : await askerOfRun(askerDeps, stickId, runId, false);
          if (!asker) return c.json({ error: "Only somebody of your own business can start work on its code, in your own chat. No card was shown. Nothing was done." }, 403);
          return c.json({ result: await codeJobs.ask(stickId, asker.userId, args) });
        } catch (error) {
          if (error instanceof GithubError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      }
      const res = await handles.app.request(r.path, {
        method: r.method,
        headers: {
          authorization: `Bearer ${secret}`,
          "x-sticks-stick": stickId,
          "x-sticks-run": runId,
          "x-sticks-thread": threadId,
          ...(requestedBy ? { "x-sticks-requested-by": requestedBy } : {}),
          ...(r.body ? { "content-type": "application/json" } : {}),
        },
        ...(r.body ? { body: JSON.stringify(r.body) } : {}),
      });
      const text = await res.text();
      let result: unknown = text;
      try {
        result = JSON.parse(text);
      } catch {
        // not JSON: pass the text on
      }
      // Counted for the owner's report (own-times.ts).
      if (res.ok) await noteMail(sql, stickId, String(body.tool ?? ""), result).catch((error) => logger.error("a sent email is not counted", error));
      // The answer to an email that went out is waited for by itself.
      if (res.ok && tracking && who && requestedBy && result && typeof result === "object") {
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
        const waits = await stickChatOf(runId, threadId)
          .then((chat) => trackSent(tracking!, { stick: stickId, ...chat, user: who.userId }, tool, args, result))
          .catch((error) => {
            logger.error("a sent email is not waited for", error); // it did go out, and the Stick is told that
            return false;
          });
        if (waits) result = { ...result, tracking: TRACKED_NOTE };
      }
      if (res.status === 404 && typeof result === "string") return c.json({ error: `The ${r.plugin} plugin is not set up on this engine. Nothing was done.` }, 404);
      return c.json(res.ok ? { result } : { error: (result as { error?: unknown })?.error ?? `HTTP ${res.status}` }, res.ok ? 200 : (res.status as 400));
    } catch (error) {
      if (error instanceof StickToolError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  // GitHub through the Sticks GitHub App (github-app.ts, Ray 2026-12-06). The App's secrets are optional: without them
  // the GitHub tools say GitHub is not set up. A company's owner or admin gets an install link; GitHub sends them back to
  // /internal/github/setup with a state this engine signed for their organization.
  const githubConfig = ((): GithubAppConfig | undefined => {
    try {
      return {
        appId: readSecret("github_app_id", dir),
        privateKey: readSecret("github_app_private_key", dir),
        slug: readSecret("github_app_slug", dir),
        clientId: readSecret("github_app_client_id", dir),
        clientSecret: readSecret("github_app_client_secret", dir),
      };
    } catch {
      return undefined;
    }
  })();
  // A hung GitHub connection must not hold a Stick's run forever.
  const githubFetch: GithubFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const githubTokens = githubConfig ? new InstallationTokens(githubConfig, githubFetch) : undefined;
  const githubDeps: GithubDeps = { query: sql, fetcher: githubFetch, tokens: githubTokens, openFile: openFoundFile, installHint: githubConfig ? "Call connect_app with \"github\": its card has the button that connects it." : "",
    lent: async (stick, userId) => lentFor(stick, await pulsarNameFor(sql, stick, userId)) };
  // A Stick asks before it works on a business's code (code-jobs.ts, patch 0126).
  {
    const jobSys = <T>(fn: () => Promise<T>) => runAsSystem("sticks code jobs", fn);
    const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
    const jobs = (codeJobs = new CodeJobs({
      query: sql,
      repos: async (stick, userId) => {
        if (!githubTokens || (!(await installationsForStick(sql, stick)).length && !(await githubDeps.lent!(stick, userId)).length)) return undefined;
        return (await runGithubTool(githubDeps, stick, "list_repos", {}, undefined, userId)) as Repo[];
      },
      isAdmin: async (stick, userId) => {
        const [at] = (await sql(`SELECT m.role FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN member m ON m."organizationId" = s."organizationId" WHERE b.id = $1 AND m."userId" = $2`, [stick, userId])) as Array<{ role: string | null }>;
        return holdsOrgAdminRole(at?.role);
      },
      spent: (stick, since) => spentSince(sql, stick, since),
      postAsk: (stick, text, detail, actions, task) => jobSys(() => store.postAsk(stick, text, detail, undefined, { actions, task, json: detail.startsWith("{") })),
      postNote: (stick, text) => jobSys(() => store.postNote(stick, text)),
      closeAsk: (a) => jobSys(() => store.closeAsk(a)),
      withdrawAsk: (a) => jobSys(() => store.withdrawAsk(a)),
      startStick: (stick, prompt) => jobSys(() => store.startStick(stick, prompt, true)),
      busy: async (stick, run) => ((await sql(`SELECT 1 FROM runs WHERE "botId" = $1 AND id <> $2 AND status::text NOT IN ('completed', 'failed', 'cancelled') AND trigger <> 'routine' LIMIT 1`, [stick, run])) as unknown[]).length > 0,
      lastWords: (runId) =>
        jobSys(() => handles.prisma.message.findFirst({ where: { runId, role: "bot" }, orderBy: { seq: "desc" }, select: { blocks: true } })).then((m) => (m ? blocksText(m.blocks) : "")),
    }));
    askAnswerHooks.push((input) => jobs.answer(input));
    sticksTurnSteers.push(jobs.steer);
    runFinishedHooks.push(jobs.finished);
    // The card in the app: what the job is doing, the repositories to pick from, Start and Stop.
    const jobFor = async (c: { req: { param: (name: "id") => string; raw: Request } }) => {
      const raw = sessionTokenFrom(c.req.raw.headers);
      const person = raw ? await signedPersonOf(sql, raw) : undefined;
      const job = person ? await jobs.get(c.req.param("id")) : undefined;
      const stick = job ? await stickRef(sql, job.bot_id, undefined) : undefined;
      if (!person || !job || !stick || !(await mayActForStick(sql, raw, stick))) return undefined;
      return { job, by: { userId: person.userId, admin: person.org === stick.org && holdsOrgAdminRole(person.role) } };
    };
    const gone = { error: "This code job is not there any more." };
    handles.app.get("/internal/code-jobs/:id", async (c) => {
      const at = await jobFor(c);
      return at ? c.json(await jobs.view(at.job, at.by)) : c.json(gone, 404);
    });
    handles.app.get("/internal/code-jobs/:id/repos", async (c) => {
      const at = await jobFor(c);
      if (!at?.by.admin) return c.json(gone, 404);
      const repos = ((await runGithubTool(githubDeps, at.job.bot_id, "list_repos", {}, undefined, at.by.userId).catch(() => [])) as Repo[]).map((r) => ({ name: r.full_name, about: r.description ?? "" }));
      return c.json({ repos });
    });
    handles.app.post("/internal/code-jobs/:id/start", async (c) => {
      const at = await jobFor(c);
      if (!at) return c.json(gone, 404);
      const r = await jobs.start(at.job.id, at.by, (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
      return c.json(r.body, r.status);
    });
    handles.app.post("/internal/code-jobs/:id/stop", async (c) => {
      const at = await jobFor(c);
      if (!at) return c.json(gone, 404);
      const r = await jobs.stop(at.job.id, at.by);
      // The chat's own Stop, as this person: it ends the Stick's run and its helpers'.
      if (r.stick) {
        const headers = new Headers(c.req.raw.headers);
        headers.set("content-type", "application/json");
        headers.delete("content-length");
        const res = await handles.app.request("/rpc/threads/stop", { method: "POST", headers, body: JSON.stringify({ json: { botId: r.stick } }) });
        if (!res.ok) logger.error("a stopped code job's run goes on", new Error(`HTTP ${res.status}`));
      }
      return c.json(r.body, r.status);
    });
  }
  // The hub's dev team hands coding to Claude Code (claude-team.ts, patch 0146), for the platform's administrator alone. It
  // does nothing until they connect their own task there.
  const claudeTeam = ((): ClaudeTeam | undefined => {
    if (!claudeTeamOn(env)) return undefined;
    const teamSys = <T>(fn: () => Promise<T>) => runAsSystem("the hub's dev team", fn);
    const store = tenderAskStore({ prisma: handles.prisma, realtime, enqueue: (runId) => handles.jobs.enqueue(runContinueJob(runId)).then(() => undefined) });
    return new ClaudeTeam({
      query: sql,
      secret: () => engineSecretFrom(dir),
      // Never followed to another address, because the token goes with it.
      fetcher: (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(60_000) }),
      github: async (path, accept) => {
        const space = await hubTeamSpace(sql);
        if (!githubTokens || !space) return undefined;
        const [at] = (await sql(
          `SELECT g.installation_id::text AS id FROM sticks_github_installs g JOIN spaces s ON s."organizationId" = g.org_id WHERE s.id = $1 AND lower(g.account) = lower($2) LIMIT 1`,
          [space, path.split("/")[2] ?? ""],
        ).catch(() => [])) as Array<{ id: string }>;
        if (!at) return undefined;
        try {
          const res = await fetch(`https://api.github.com${path}`, { headers: { accept, "x-github-api-version": "2022-11-28", "user-agent": "sticks-engine", authorization: `Bearer ${await githubTokens.token(at.id)}` }, signal: AbortSignal.timeout(30_000) });
          return res.ok ? await res.text() : undefined;
        } catch {
          return undefined;
        }
      },
      space: () => hubTeamSpace(sql),
      isAdmin: async (userId) => {
        const admin = (env.HUB_ADMIN_EMAIL ?? "").trim().toLowerCase();
        return admin.includes("@") && ((await sql(`SELECT 1 FROM "user" WHERE id = $1 AND lower(email) = $2`, [userId, admin])) as unknown[]).length > 0;
      },
      startStick: (stick, prompt) => teamSys(() => store.startStick(stick, prompt)),
      postNote: (stick, text) => teamSys(() => store.postNote(stick, text)),
      busy: async (stick) => ((await sql(`SELECT 1 FROM runs WHERE "botId" = $1 AND status::text NOT IN ('completed', 'failed', 'cancelled') LIMIT 1`, [stick])) as unknown[]).length > 0,
      timezone: clock,
    });
  })();
  if (claudeTeam) {
    const team = claudeTeam;
    // Both locks: the platform's administrator, in the hub team's own space. Anybody else is told that there is nothing here.
    const adminOf = async (headers: Headers): Promise<string | undefined> => {
      const raw = sessionTokenFrom(headers);
      if (!raw || !(await isHubAdminSession(sql, raw, env)) || !(await hubTeamSpaceFor(sql, raw))) return undefined;
      return (await signedPersonOf(sql, raw))?.userId;
    };
    const notHere = { error: "not found" };
    handles.app.get("/internal/dev-team", async (c) => {
      const user = await adminOf(c.req.raw.headers);
      return user ? c.json(await team.view(user), 200, { "cache-control": "no-store" }) : c.json(notHere, 404);
    });
    const press = (path: string, act: (user: string, body: Record<string, unknown>) => ReturnType<ClaudeTeam["run"]>) =>
      handles.app.post(`/internal/dev-team/${path}`, async (c) => {
        const user = await adminOf(c.req.raw.headers);
        if (!user) return c.json(notHere, 404);
        const r = await act(user, (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
        return c.json(r.body, r.status);
      });
    press("connect", (user, body) => team.connect(user, body.url, body.token));
    press("disconnect", (user) => team.disconnect(user));
    press("start", (user) => team.run(user, true));
    press("stop", (user) => team.run(user, false));
    handles.app.post(CLAUDE_CODE_TOOL_PATH, async (c) => {
      const secret = engineSecretFrom(dir);
      if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
      const r = await team.tool(c.req.header("x-sticks-stick") ?? "", (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
      return c.json(r.body, r.status);
    });
    const look = once(() => (drainFlag.draining ? Promise.resolve() : team.pass()).catch((error) => logger.error("the dev team's look failed", error)));
    setInterval(() => void look(), CLAUDE_TEAM_EVERY_MS).unref();
  }
  const orgAdminOf = async (headers: Headers): Promise<string | undefined> => {
    const raw = sessionTokenFrom(headers);
    if (!raw) return undefined;
    const rows = (await sql(
      // The session's own active organization, never "any organization this user is an admin of".
      `SELECT m."organizationId" AS org FROM session se JOIN member m ON m."userId" = se."userId" AND m."organizationId" = se."activeOrganizationId"
       WHERE se.token = $1 AND se."expiresAt" > $2 AND m.role IN ('owner', 'admin')`,
      [raw, new Date()],
    )) as { org: string }[];
    return rows[0]?.org;
  };
  // A short pass to read Supacharge's lessons, for this server's own Pulsar only (lessons-pass.ts, Ray 2026-12-27).
  const lessonsPass = new LessonsPass(githubConfig, sql, githubFetch);
  handles.app.post("/internal/lessons/pass", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    try {
      return c.json(await lessonsPass.get(), 200, { "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof GithubError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  // What the app's Plugins screen shows on its GitHub row: whether this server has the App, and whether the signed-in
  // member's company has installed it. Any member of the session's active organization may read it.
  handles.app.get("/internal/github/status", async (c) => {
    const raw = sessionTokenFrom(c.req.raw.headers);
    if (!raw) return c.json({ error: "sign in first" }, 401);
    const rows = (await sql(
      `SELECT se."activeOrganizationId" AS org FROM session se JOIN member m ON m."userId" = se."userId" AND m."organizationId" = se."activeOrganizationId"
       WHERE se.token = $1 AND se."expiresAt" > $2`,
      [raw, new Date()],
    )) as { org: string }[];
    const org = rows[0]?.org;
    if (!org) return c.json({ error: "sign in first" }, 401);
    // The owners one by one, and whether this person may change them, for the page's Disconnect (github-owners.ts).
    const status = await githubStatus(sql, org, Boolean(githubConfig));
    if (!githubConfig) return c.json(status);
    return c.json({ ...status, installations: await githubOwners(sql, org), can_change: (await orgAdminOf(c.req.raw.headers)) === org });
  });
  handles.app.get("/internal/github/install-link", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!githubConfig || !secret) return c.json({ error: "GitHub is not set up on this server" }, 503);
    const org = await orgAdminOf(c.req.raw.headers);
    if (!org) return c.json({ error: "only the company's owner or an admin can connect GitHub" }, 401);
    return c.json({ url: await connectLink(sql, githubConfig, org, secret), owners: ownersLink(githubConfig, org, secret) });
  });
  // The business's own repositories, for the owner who picks which of them another of their businesses may use.
  handles.app.get("/internal/github/repos", async (c) => {
    const org = await orgAdminOf(c.req.raw.headers);
    if (!org) return c.json({ error: "only the business's owner or an admin sees the repositories" }, 401);
    if (!githubTokens) return c.json({ repos: [] });
    try {
      return c.json({ repos: await ownRepos(sql, githubFetch, githubTokens, org) });
    } catch (error) {
      if (error instanceof GithubError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  // One GitHub owner off, the others stay. Before the Sticks' own /internal/github/:op, which takes the engine's secret.
  handles.app.post("/internal/github/disconnect", async (c) => {
    if (!githubConfig) return c.json({ error: "GitHub is not set up on this server" }, 503);
    const org = await orgAdminOf(c.req.raw.headers);
    if (!org) return c.json({ error: "Only the business's owner or an admin can disconnect GitHub. Nothing was changed." }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { installation?: unknown };
    try {
      return c.json({ disconnected: await disconnectOwner(sql, githubFetch, githubConfig, org, String(body?.installation ?? "")) });
    } catch (error) {
      if (error instanceof GithubError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  handles.app.get("/internal/github/setup", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!githubConfig || !secret) return c.text("GitHub is not set up on this server.", 503);
    const org = verifyState(c.req.query("state") ?? "", secret);
    if (!org) return c.text("This link has expired. Open Connect GitHub again from Sticks.", 400);
    try {
      const accounts = (
        await saveInstallation(sql, githubFetch, githubConfig, org, c.req.query("installation_id") ?? "", c.req.query("code") ?? "", c.req.query("setup_action") ?? "")
      ).filter(Boolean);
      return c.text(`GitHub is connected${accounts.length ? ` for ${accounts.join(", ")}` : ""}. Your Sticks can now use the repos you picked. You can close this page.`);
    } catch (error) {
      if (error instanceof NothingInstalled) return c.redirect(installLink(githubConfig, org, secret), 302);
      if (error instanceof GithubError) return c.text(error.message, error.status as 400);
      throw error;
    }
  });
  handles.app.post("/internal/github/:op", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const stick = c.req.header("x-sticks-stick") ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stick)) return c.json({ error: "which Stick is calling is required" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const op = c.req.param("op");
      const run = c.req.header("x-sticks-run") ?? "";
      const pass = await codeJobs?.pass(stick, op, body, run);
      // Another business's repositories open only for the person whose ask this is: their own message, or the job they
      // started themselves. Anybody else who writes to this Stick works with this business's own.
      const who = run ? await askerOfRun(askerDeps, stick, run, false) : undefined;
      const lentTo = who && (pass ? pass.user === who.userId : !who.unasked && !who.routineId) ? who.userId : undefined;
      const answer = await runGithubTool(githubDeps, stick, op, body, pass, lentTo);
      await codeJobs?.did(stick, op, body, answer);
      return c.json(answer);
    } catch (error) {
      if (error instanceof GithubError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  const placesReady = new PlacesReady();
  handles.app.get("/internal/stick-tools/hidden", async (c) => {
    const secret = engineSecretFrom(dir);
    if (secret === undefined || !bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const approved = await approvedPlugins(sql);
    // Apps the person behind the run never connected (patch 0055, connected-apps.ts), and apps paused because the
    // company picked another home for their job (one home per job).
    const stick = c.req.query("stick") ?? "";
    const valid = /^[A-Za-z0-9_-]{1,64}$/.test(stick);
    const person = valid ? await askerFor(stick, c.req.query("run"), c.req.query("someone_else") !== "0").catch(() => undefined) : undefined;
    const extra: string[] = [];
    let places = false;
    if (appGateway && valid) {
      const call = await appGateway(stick, person?.name).catch(() => undefined);
      if (call) {
        places = await placesReady.offered(call);
        const site = (await pulsarSiteForStick(sql, stick).catch(() => undefined)) ?? stick;
        const paused = await pausedProviders(site, call);
        for (const p of paused) approved.delete(p);
        extra.push(...pausedAppTools(paused));
        // Nobody asked: no person's app opens, so none is offered.
        extra.push(...(person ? await unconnectedAppTools(`${stick}:${person.name.toLowerCase()}`, call) : APP_TOOL_NAMES));
      }
    }
    // What the person's yes does not cover (mailbox-check.ts): a check of a mailbox reads mail and opens no other app.
    if (person) extra.push(...[...PLUGIN_TOOL_NAMES, ...EMAIL_OPS.map((op) => `email_${op}`)].filter((tool) => !person.covers(tool)));
    // Nor does it start work that would go on after the owner switches it off (patch 0096).
    if (person) extra.push(...NEW_WORK_TOOLS.filter((tool) => !person.covers(tool)));
    // B-BBEE is South African law: a business whose country is known to be another one never sees the tool.
    const country = valid ? (await readLocale(sql, stick).catch(() => undefined))?.country : undefined;
    if (country && country !== "ZA") extra.push("bbbee_affidavit");
    // What the plan leaves out is not offered: such tools would only refuse.
    const site = valid ? await pulsarSiteForStick(sql, stick).catch(() => undefined) : undefined;
    if (site) {
      const plan = await readSitePlan(sql, site);
      extra.push(...PLAN_PLUGINS.filter((plugin) => !pluginAllowed(plan, plugin)).flatMap(toolsOf));
    }
    // Nobody's mailbox can be waited in: neither Gmail nor another one is connected.
    if (extra.includes("gmail_search") && extra.includes("email_search")) extra.push("track_email");
    // Only the hub's dev lead and security reviewer, and only while somebody connected Claude Code (claude-team.ts).
    if (!claudeTeam || !valid || !(await claudeTeam.offered(stick).catch(() => false))) extra.push(CLAUDE_CODE_TOOL);
    // GitHub's tools work only in a code job that a person started: before that they would only refuse (code-jobs.ts).
    const job = valid && codeJobs ? await codeJobs.now(stick).catch(() => undefined) : undefined;
    if (job) extra.push(...outsideJob(job));
    // Only the senior chief of staff writes to the owner's companies, and only their chiefs of staff answer it (chief-talk.ts).
    // The senior one has no business of its own: business_job would show it the rooms of Sticks Platforms, which has its own chief.
    extra.push(...(valid && (await isSeniorChief(sql, stick).catch(() => false)) ? ["business_job"] : [ASK_CHIEF_TOOL, ANSWER_CHIEF_TOOL]));
    if (!valid || !(await hasSenior(sql, stick, platformOwners).catch(() => false))) extra.push(ANSWER_SENIOR_TOOL);
    // The credits are the business's own: a run that answers an outsider in a chat app can't look them up.
    if (c.req.query("someone_else") !== "0") extra.push(CREDITS_LOOK_TOOL);
    // The business's figures: not for an outsider, nor for a Stick that may not see its invoices.
    if (c.req.query("someone_else") !== "0" || !valid || (accessApproval && !(await maySee(sql, stick, "Sales Invoice").catch(() => false)))) extra.push(FIGURES_TOOL);
    // Places on the map: only where Pulsar has the key for it, and not for an outsider, who would use up the business's searches.
    if (!places || c.req.query("someone_else") !== "0") extra.push(FIND_PLACES_TOOL);
    // A few changed answers a day for each Stick; a person who points out a mistake is always helped (correction-limit.ts).
    const limit = { query: sql, prisma: handles.prisma, asSystem: <T>(fn: () => Promise<T>) => runAsSystem("a Stick's corrections today", fn) };
    if (valid && (await noMoreCorrections(limit, stick, c.req.query("run") ?? "").catch(() => false))) extra.push(CORRECT_TOOL);
    const hidden = [...new Set([...hiddenStickTools(approved, { configured: Boolean(githubConfig) }), ...extra])];
    return c.json({ hidden });
  });

  // Idle and next wake (spec 7.6, brief task 8). GET /internal/idle needs the per-tenant engine secret.
  // Open streams are counted at the front door and running sandbox commands in the helper client (activity.ts).
  // Every change to either re-checks idle and pushes a change to Pulsar at once; nothing polls.
  const idle = new IdleTracker();
  const siteIdle = new Map<string, IdleTracker>();
  const streams = () => openStreams.value;
  const scripts = () => liveScripts.value;
  handles.app.get("/internal/idle", async (c) => {
    const secret = engineSecretFrom(dir);
    if (!secret) return c.json({ error: "engine secret not provisioned" }, 503);
    if (!bearerMatches(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    const now = new Date();
    const site = c.req.query("site");
    if (site !== undefined) {
      const t = knownTenant(site) ?? (await tenantBySite(sql, site));
      if (!t) return c.json({ error: "unknown site" }, 404);
      let tracker = siteIdle.get(site);
      if (!tracker) siteIdle.set(site, (tracker = new IdleTracker()));
      return c.json(tracker.update(await readIdleInputs(handles.prisma, now, streams, scripts, t.orgId), now).snapshot);
    }
    const inputs = await readIdleInputs(handles.prisma, now, streams, scripts);
    return c.json(idle.update(inputs, now).snapshot);
  });
  let checking = false;
  let again = false;
  const recheck = async (): Promise<void> => {
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    try {
      do {
        again = false;
        const now = new Date();
        const inputs = await readIdleInputs(handles.prisma, now, streams, scripts);
        const { snapshot, changed } = idle.update(inputs, now);
        if (changed) void pushIdle(env.STICKS_IDLE_PUSH_URL, snapshot, engineSecretFrom(dir));
      } while (again);
    } catch (error) {
      logger.error("idle re-check failed", error);
    } finally {
      checking = false;
    }
  };
  const offStreams = openStreams.onChange(() => void recheck());
  const offScripts = liveScripts.onChange(() => void recheck());
  // The first evaluation at start: the engine is starting, so the state is new.
  await recheck();

  const stopUpstream = handles.stop;
  return {
    ...handles,
    sql,
    pupilSaid: (userId, text) => lessonHelp.said(userId, text),
    ...(nightLook ? { nightLook } : {}),
    stop: async () => {
      scheduler.stop();
      clearInterval(defaultsTimer);
      clearInterval(briefTimer);
      clearInterval(waitsTimer);
      clearInterval(leaversTimer);
      clearInterval(pruneJobsTimer);
      clearTimeout(routineCheckFirst);
      clearInterval(routineCheckTimer);
      offStreams();
      offScripts();
      // Closing the queue waits for its last journal writes, so they land before the setup login closes.
      await stopUpstream();
      const journalAt = jobJournals.indexOf(journal);
      if (journalAt >= 0) jobJournals.splice(journalAt, 1);
      await owner.prisma.$disconnect().catch(() => undefined);
      await owner.pool.end().catch(() => undefined);
    },
  };
}

/** Wraps a timer pass so a tick is skipped while the last pass still runs (a slow tenant must not pile passes up). */
function once(pass: () => Promise<unknown>): () => Promise<unknown> {
  let running: Promise<unknown> | undefined;
  return () => {
    if (running) return running;
    running = pass().finally(() => {
      running = undefined;
    });
    return running;
  };
}
