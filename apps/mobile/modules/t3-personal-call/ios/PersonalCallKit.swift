import AVFoundation
import CallKit
import UIKit

/**
 The system call for T3 Personal: one `CXProvider` for the app, so the lock screen, the Dynamic
 Island, the car and Bluetooth headsets treat a voice call as a real call.

 It knows calls, not audio or engines. Whoever owns the call (today `PersonalCall`, the outgoing
 voice call to a thread) passes `Handlers` and does the audio work in them:

 - `configureAudio` runs inside CallKit's start (and, later, answer) action: set the session's
   category there and let CallKit activate it.
 - `didActivate` / `didDeactivate`: CallKit's audio session activation, the only point where call
   audio may start.
 - `endedBySystem`: the car, the lock screen, a headset button, or another call ended it.
 - `muted`: mute from the system call UI.

 Incoming calls (an agent ringing William, README: phoneIncomingCalls): `PersonalVoip` reports
 each VoIP push here with `reportIncoming`. Answering configures the call's audio, keeps the ring
 in `answeredRing` until the app's voice call adopts it (`PersonalCall.begin` with its ring id),
 and tells `incoming.answered`; declining or 40 s without an answer tells `incoming.ended`. From
 then on an answered call is the same as an outgoing one. Answered on the lock screen, the app stays
 in the background, so the answer holds a background task until the voice call goes live, and a
 watchdog ends a call that isn't live after `answerSeconds` (reported as missed), whether or not
 JavaScript ever ran: never a connected call with no voice. CallKit needs the `voip` background
 mode in Info.plist for either direction (phoneConfig.ts adds it); without it every transaction
 fails as unentitled.
 */
final class PersonalCallKit: NSObject, CXProviderDelegate {
  struct Handlers {
    var configureAudio: () -> Void = { PersonalCallKit.configureCallAudio() }
    var didActivate: (AVAudioSession) -> Void = { _ in }
    var didDeactivate: (AVAudioSession) -> Void = { _ in }
    var endedBySystem: (UUID) -> Void = { _ in }
    var muted: (UUID, Bool) -> Void = { _, _ in }
  }

  /// What became of incoming rings: answered (the app starts the voice call), or "declined" / "missed".
  struct IncomingHandlers {
    var answered: (IncomingRing) -> Void = { _ in }
    var ended: (IncomingRing, String) -> Void = { _, _ in }
    /// False until the app's module listens; ends before then wait in `unreportedEnds`.
    var isListening = false
  }

  /// How long an incoming ring rings before it counts as missed (the server waits a little longer).
  static let ringSeconds: TimeInterval = 40
  /// How long an answered ring may take to go live (JS gives up at 45 s and reports it itself).
  static let answerSeconds: TimeInterval = 50

  static let shared = PersonalCallKit()

  var handlers = Handlers()
  var incoming = IncomingHandlers()
  /// An answered ring the app's voice call hasn't adopted yet (the app may still be launching).
  private(set) var answeredRing: IncomingRing?
  /// Ring ends the app wasn't running to hear; it reports them to the server when it starts.
  private(set) var unreportedEnds: [(IncomingRing, String)] = []
  /// Whether CallKit's audio session is active now, for a call adopted after activation.
  private(set) var audioActive = false
  private var ringing: [UUID: IncomingRing] = [:]
  private var incomingCalls = Set<UUID>()
  private let provider: CXProvider
  private let controller = CXCallController()
  /// Calls this app asked CallKit to end; any other end came from the system.
  private var endingFromApp = Set<UUID>()
  private var activeCalls = Set<UUID>()
  /// Answered rings whose voice call isn't live yet, with the background task that keeps the app up.
  private var answering: [UUID: (ring: IncomingRing, task: UIBackgroundTaskIdentifier)] = [:]

  private override init() {
    let configuration = CXProviderConfiguration()
    configuration.supportsVideo = false
    configuration.maximumCallGroups = 1
    configuration.maximumCallsPerCallGroup = 1
    configuration.supportedHandleTypes = [.generic]
    configuration.includesCallsInRecents = false
    provider = CXProvider(configuration: configuration)
    super.init()
    provider.setDelegate(self, queue: nil)
  }

  /// Starts an outgoing call named `title`. `done` gets nil once CallKit accepted it, or why not.
  func startOutgoing(id: UUID, title: String, done: @escaping (String?) -> Void) {
    let handle = CXHandle(type: .generic, value: title)
    let start = CXStartCallAction(call: id, handle: handle)
    start.isVideo = false
    controller.request(CXTransaction(action: start)) { [weak self] error in
      DispatchQueue.main.async {
        guard let self else { return }
        if let error {
          done(PersonalCallKit.describe(error))
          return
        }
        let update = CXCallUpdate()
        update.remoteHandle = handle
        update.localizedCallerName = title
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsDTMF = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        self.provider.reportCall(with: id, updated: update)
        self.activeCalls.insert(id)
        done(nil)
      }
    }
  }

  /// The call's media connected: the system UI starts its timer (an answered call's already runs).
  func reportConnected(_ id: UUID) {
    guard !incomingCalls.contains(id) else {
      if answering[id] != nil { NSLog("[T3PersonalCall] answered call is live") }
      settleAnswering(id)
      return
    }
    provider.reportOutgoingCall(with: id, connectedAt: Date())
  }

  /// Keeps the app running while an answered call starts, and ends it if it isn't live in time.
  private func watchAnswering(_ ring: IncomingRing) {
    var task = UIBackgroundTaskIdentifier.invalid
    task = UIApplication.shared.beginBackgroundTask(withName: "T3PersonalCall.answer") {
      [weak self] in
      // Out of background time: the watchdog still runs if the system wakes the app again.
      UIApplication.shared.endBackgroundTask(task)
      if let entry = self?.answering[ring.id], entry.task == task {
        self?.answering[ring.id] = (ring, .invalid)
      }
    }
    answering[ring.id] = (ring, task)
    DispatchQueue.main.asyncAfter(deadline: .now() + PersonalCallKit.answerSeconds) {
      [weak self] in
      guard let self, self.answering[ring.id] != nil else { return }
      NSLog("[T3PersonalCall] answered call not live in %.0f s; ending it", PersonalCallKit.answerSeconds)
      self.settleAnswering(ring.id)
      if self.answeredRing?.id == ring.id { self.answeredRing = nil }
      // As a system end, so a voice call that adopted it tears down and JS hears `onEnded`.
      self.endFromSystem(ring.id)
      self.ringEnded(ring, "missed")
    }
  }

  private func settleAnswering(_ id: UUID) {
    guard let entry = answering.removeValue(forKey: id) else { return }
    if entry.task != .invalid { UIApplication.shared.endBackgroundTask(entry.task) }
  }

  // MARK: Incoming calls

  /// Shows `ring` as an incoming call. iOS requires one per VoIP push, so this always reports,
  /// then calls `done` (PushKit's completion).
  func reportIncoming(_ ring: IncomingRing, done: @escaping () -> Void) {
    let update = CXCallUpdate()
    update.remoteHandle = CXHandle(type: .generic, value: ring.caller)
    update.localizedCallerName = ring.caller
    update.hasVideo = false
    update.supportsHolding = false
    update.supportsDTMF = false
    update.supportsGrouping = false
    update.supportsUngrouping = false
    provider.reportNewIncomingCall(with: ring.id, update: update) { [weak self] error in
      DispatchQueue.main.async {
        defer { done() }
        guard let self else { return }
        if let error {
          // Do Not Disturb, a blocked caller, or another call: the system didn't ring.
          NSLog("[T3PersonalCall] incoming call not shown: %@", PersonalCallKit.describe(error))
          if ring.valid { self.ringEnded(ring, "missed") }
          return
        }
        guard ring.valid else {
          // A push we can't answer still had to show a call; end it at once.
          self.provider.reportCall(with: ring.id, endedAt: Date(), reason: .failed)
          return
        }
        self.ringing[ring.id] = ring
        self.activeCalls.insert(ring.id)
        self.incomingCalls.insert(ring.id)
        DispatchQueue.main.asyncAfter(deadline: .now() + PersonalCallKit.ringSeconds) {
          [weak self] in
          guard let self, self.ringing.removeValue(forKey: ring.id) != nil else { return }
          self.activeCalls.remove(ring.id)
          self.incomingCalls.remove(ring.id)
          self.provider.reportCall(with: ring.id, endedAt: Date(), reason: .unanswered)
          self.ringEnded(ring, "missed")
        }
      }
    }
  }

  /// The answered ring whose id is `ringId`, handed to the voice call that answers it, once.
  func takeAnswered(ringId: String) -> IncomingRing? {
    guard let ring = answeredRing, ring.ringId == ringId else { return nil }
    answeredRing = nil
    return ring
  }

  /// Hangs up an answered ring whose voice call never started (no connection to its server).
  func endAnswered(ringId: String) {
    guard let ring = takeAnswered(ringId: ringId) else { return }
    end(ring.id) {}
  }

  /// The answered ring still waiting for its voice call (the app launched to answer it).
  var pendingAnswered: IncomingRing? { answeredRing }

  func takeUnreportedEnds() -> [(IncomingRing, String)] {
    defer { unreportedEnds = [] }
    return unreportedEnds
  }

  private func ringEnded(_ ring: IncomingRing, _ reason: String) {
    if incoming.isListening { incoming.ended(ring, reason) } else { unreportedEnds.append((ring, reason)) }
  }

  /// Ends a call from the app; `failed` runs if CallKit refuses (the call is already gone).
  func end(_ id: UUID, failed: @escaping () -> Void) {
    endingFromApp.insert(id)
    controller.request(CXTransaction(action: CXEndCallAction(call: id))) { [weak self] error in
      guard error != nil else { return }
      DispatchQueue.main.async {
        self?.endingFromApp.remove(id)
        failed()
      }
    }
  }

  /// Ends a call as the system would (a call taken on hold), so the owner hears `endedBySystem`.
  func endFromSystem(_ id: UUID) {
    controller.request(CXTransaction(action: CXEndCallAction(call: id))) { _ in }
  }

  func setMuted(_ id: UUID, _ muted: Bool) {
    controller.request(CXTransaction(action: CXSetMutedCallAction(call: id, muted: muted))) { _ in }
  }

  static func describe(_ error: Error) -> String {
    let code = (error as NSError).code
    switch (error as NSError).domain {
    case CXErrorDomainRequestTransaction:
      switch CXErrorCodeRequestTransactionError.Code(rawValue: code) {
      case .unentitled: return "unentitled (no voip background mode)"
      case .unknownCallProvider: return "unknown call provider"
      case .emptyTransaction: return "empty transaction"
      case .unknownCallUUID: return "unknown call"
      case .callUUIDAlreadyExists: return "call already exists"
      case .invalidAction: return "invalid action"
      case .maximumCallGroupsReached: return "another call is active"
      default: return "request failed (\(code))"
      }
    default:
      return error.localizedDescription
    }
  }

  // MARK: CXProviderDelegate

  func providerDidReset(_ provider: CXProvider) {
    let ended = activeCalls.subtracting(endingFromApp)
    activeCalls.removeAll()
    endingFromApp.removeAll()
    for ring in ringing.values { ringEnded(ring, "missed") }
    ringing.removeAll()
    incomingCalls.removeAll()
    answeredRing = nil
    for id in Array(answering.keys) { settleAnswering(id) }
    for id in ended { handlers.endedBySystem(id) }
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    handlers.configureAudio()
    provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
    guard let ring = ringing.removeValue(forKey: action.callUUID) else {
      action.fail()
      return
    }
    handlers.configureAudio()
    answeredRing = ring
    action.fulfill()
    NSLog(
      "[T3PersonalCall] ring answered (app %@, JS listening %@)",
      UIApplication.shared.applicationState == .active ? "active" : "background",
      incoming.isListening ? "yes" : "no")
    watchAnswering(ring)
    incoming.answered(ring)
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    if let ring = ringing.removeValue(forKey: action.callUUID) {
      // Declined from the incoming call screen.
      activeCalls.remove(action.callUUID)
      incomingCalls.remove(action.callUUID)
      action.fulfill()
      ringEnded(ring, "declined")
      return
    }
    if answeredRing?.id == action.callUUID { answeredRing = nil }
    settleAnswering(action.callUUID)
    incomingCalls.remove(action.callUUID)
    let fromApp = endingFromApp.remove(action.callUUID) != nil
    activeCalls.remove(action.callUUID)
    action.fulfill()
    if !fromApp { handlers.endedBySystem(action.callUUID) }
  }

  func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    handlers.muted(action.callUUID, action.isMuted)
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    // A phone call came in and William took it: the voice call ends rather than wait on hold.
    action.fulfill()
    if action.isOnHold { endFromSystem(action.callUUID) }
  }

  func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    audioActive = true
    handlers.didActivate(audioSession)
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    audioActive = false
    handlers.didDeactivate(audioSession)
  }

  /// The audio session a call runs in, set while CallKit starts or answers it; CallKit activates it.
  static func configureCallAudio() {
    try? AVAudioSession.sharedInstance().setCategory(
      .playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .defaultToSpeaker])
  }
}

/// An agent's ring, from its VoIP push (apps/server/src/personal/phoneCalls/PhoneCalls.ts).
struct IncomingRing {
  let id: UUID
  let ringId: String
  let threadId: String
  let environmentId: String
  let caller: String
  let reason: String
  let decision: String

  /// A push without a ring id and thread can't be answered; it still has to show (and end) a call.
  var valid: Bool { !ringId.isEmpty && !threadId.isEmpty && !environmentId.isEmpty }

  init(payload: [AnyHashable: Any]) {
    func text(_ key: String) -> String { (payload[key] as? String) ?? "" }
    id = UUID()
    ringId = text("ringId")
    threadId = text("threadId")
    environmentId = text("environmentId")
    let caller = text("caller")
    self.caller = caller.isEmpty ? "T3 Personal" : caller
    reason = text("reason")
    decision = text("decision")
  }

  var body: [String: Any] {
    [
      "ringId": ringId, "threadId": threadId, "environmentId": environmentId, "caller": caller,
      "reason": reason, "decision": decision,
    ]
  }
}
