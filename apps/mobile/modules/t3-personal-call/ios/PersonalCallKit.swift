import AVFoundation
import CallKit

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

 Incoming calls (W73, David calling William) reuse this as is: add `reportIncoming` that calls
 `provider.reportNewIncomingCall`, and a `CXAnswerCallAction` handler that calls `configureAudio`
 and fulfils. Everything after answering is the same as an outgoing call. CallKit needs the
 `voip` background mode in Info.plist for either direction (phoneConfig.ts adds it); without it
 every transaction fails as unentitled.
 */
final class PersonalCallKit: NSObject, CXProviderDelegate {
  struct Handlers {
    var configureAudio: () -> Void = {}
    var didActivate: (AVAudioSession) -> Void = { _ in }
    var didDeactivate: (AVAudioSession) -> Void = { _ in }
    var endedBySystem: (UUID) -> Void = { _ in }
    var muted: (UUID, Bool) -> Void = { _, _ in }
  }

  static let shared = PersonalCallKit()

  var handlers = Handlers()
  private let provider: CXProvider
  private let controller = CXCallController()
  /// Calls this app asked CallKit to end; any other end came from the system.
  private var endingFromApp = Set<UUID>()
  private var activeCalls = Set<UUID>()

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

  /// The call's media connected: the system UI starts its timer.
  func reportConnected(_ id: UUID) {
    provider.reportOutgoingCall(with: id, connectedAt: Date())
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
    for id in ended { handlers.endedBySystem(id) }
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    handlers.configureAudio()
    provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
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
    handlers.didActivate(audioSession)
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    handlers.didDeactivate(audioSession)
  }
}
