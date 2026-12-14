import AVFoundation
import CallKit
import ExpoModulesCore
import WebRTC

/**
 T3 Personal's voice call on iOS (apps/mobile/src/personal/voiceCall/).

 - CallKit: the call is a system VoIP call, so it shows on the lock screen and in CarPlay, routes
   to car and Bluetooth audio, and the car's hang-up and mute buttons reach the app.
 - The audio session: CallKit activates it. In `webrtc` mode (the Codex and OpenAI engines) it is
   handed to react-native-webrtc's WebRTC in manual-audio mode; in `local` mode this module
   captures 16 kHz mono PCM (with Apple's echo cancellation) and plays the voice's MP3 replies.
 - Without CallKit (it refuses, as some simulators do) the module activates the session itself.
 */
public class T3PersonalCallModule: Module {
  private lazy var call = PersonalCall { [weak self] name, body in
    self?.sendEvent(name, body)
  }

  public func definition() -> ModuleDefinition {
    Name("T3PersonalCall")
    Events("onAudioActive", "onEnded", "onMuted", "onPcm")

    AsyncFunction("begin") { (title: String, mode: String, promise: Promise) in
      self.call.begin(title: title, mode: mode) { callKit in
        promise.resolve(["callKit": callKit])
      }
    }.runOnQueue(.main)

    AsyncFunction("connected") { self.call.connected() }.runOnQueue(.main)
    AsyncFunction("finish") { self.call.finish() }.runOnQueue(.main)
    AsyncFunction("setMuted") { (muted: Bool) in self.call.requestMuted(muted) }.runOnQueue(.main)
    Function("route") { () -> [String: String] in PersonalCall.route() }

    AsyncFunction("startCapture") { () throws in try self.call.startCapture() }.runOnQueue(.main)
    AsyncFunction("play") { (mp3: String, promise: Promise) in
      self.call.play(mp3: mp3) { promise.resolve(nil) }
    }.runOnQueue(.main)
    AsyncFunction("stopPlayback") { self.call.stopPlayback() }.runOnQueue(.main)
  }
}

final class PersonalCall: NSObject, CXProviderDelegate {
  private let emit: (String, [String: Any]) -> Void
  private let provider: CXProvider
  private let controller = CXCallController()
  private var uuid: UUID?
  private var mode = "webrtc"
  private var callKit = false
  private var endingFromApp = false
  private var onReady: ((Bool) -> Void)?
  private var audioActive = false

  // The local engine's audio.
  private var engine: AVAudioEngine?
  private let playerNode = AVAudioPlayerNode()
  private var playerFormat: AVAudioFormat?
  private var playDone: (() -> Void)?
  private var pending: [Float] = []
  private let pcmQueue = DispatchQueue(label: "t3personal.call.pcm")
  private static let chunkSamples = 1_600
  private static let pcmFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!

  init(emit: @escaping (String, [String: Any]) -> Void) {
    self.emit = emit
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

  // MARK: The call

  /// Starts the system call and calls `ready` once its audio session is active.
  func begin(title: String, mode: String, ready: @escaping (Bool) -> Void) {
    if uuid != nil { finish() }
    self.mode = mode
    endingFromApp = false
    audioActive = false
    onReady = ready
    let id = UUID()
    uuid = id
    if mode == "webrtc" {
      // WebRTC waits for CallKit's session instead of activating its own.
      let configuration = RTCAudioSessionConfiguration.webRTC()
      configuration.categoryOptions = [.allowBluetooth, .defaultToSpeaker]
      RTCAudioSessionConfiguration.setWebRTC(configuration)
      RTCAudioSession.sharedInstance().useManualAudio = true
      RTCAudioSession.sharedInstance().isAudioEnabled = false
    }
    let handle = CXHandle(type: .generic, value: title)
    let start = CXStartCallAction(call: id, handle: handle)
    start.isVideo = false
    controller.request(CXTransaction(action: start)) { [weak self] error in
      DispatchQueue.main.async {
        guard let self, self.uuid == id else { return }
        if error != nil {
          self.callKit = false
          self.activateWithoutCallKit()
          return
        }
        self.callKit = true
        let update = CXCallUpdate()
        update.remoteHandle = handle
        update.localizedCallerName = title
        update.supportsHolding = false
        update.supportsDTMF = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        self.provider.reportCall(with: id, updated: update)
        // CallKit activates the session shortly; don't hold the call if it never says so.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
          guard let self, self.uuid == id, !self.audioActive else { return }
          self.activateWithoutCallKit()
        }
      }
    }
  }

  func connected() {
    guard let uuid, callKit else { return }
    provider.reportOutgoingCall(with: uuid, connectedAt: Date())
  }

  /// Ends the call from the app (hang-up, idle timeout, a failure).
  func finish() {
    guard let id = uuid else { return }
    endingFromApp = true
    if callKit {
      controller.request(CXTransaction(action: CXEndCallAction(call: id))) { [weak self] error in
        if error != nil { DispatchQueue.main.async { self?.tearDown(reportEnd: false) } }
      }
    } else {
      tearDown(reportEnd: false)
    }
  }

  func requestMuted(_ muted: Bool) {
    guard let uuid, callKit else { return }
    controller.request(CXTransaction(action: CXSetMutedCallAction(call: uuid, muted: muted))) { _ in }
  }

  private func configureSession() {
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(
      .playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .defaultToSpeaker])
  }

  private func activateWithoutCallKit() {
    configureSession()
    try? AVAudioSession.sharedInstance().setActive(true)
    audioDidActivate(AVAudioSession.sharedInstance())
  }

  private func audioDidActivate(_ session: AVAudioSession) {
    guard !audioActive else { return }
    audioActive = true
    if mode == "webrtc" {
      RTCAudioSession.sharedInstance().audioSessionDidActivate(session)
      RTCAudioSession.sharedInstance().isAudioEnabled = true
    }
    emit("onAudioActive", ["callKit": callKit, "route": PersonalCall.route()])
    let ready = onReady
    onReady = nil
    ready?(callKit)
  }

  private func tearDown(reportEnd: Bool) {
    let wasCall = uuid != nil
    uuid = nil
    stopCapture()
    if mode == "webrtc" {
      RTCAudioSession.sharedInstance().isAudioEnabled = false
      RTCAudioSession.sharedInstance().useManualAudio = false
    }
    if !callKit { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    audioActive = false
    let ready = onReady
    onReady = nil
    ready?(callKit)
    if wasCall && reportEnd { emit("onEnded", ["reason": "system"]) }
  }

  // MARK: CXProviderDelegate

  func providerDidReset(_ provider: CXProvider) {
    tearDown(reportEnd: true)
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    configureSession()
    provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    // From the car, the lock screen or Control Center, unless the app asked.
    tearDown(reportEnd: !endingFromApp)
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    emit("onMuted", ["muted": action.isMuted])
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    // A phone call came in and William took it: the voice call ends rather than wait on hold.
    action.fulfill()
    if action.isOnHold { finishFromSystem() }
  }

  private func finishFromSystem() {
    endingFromApp = false
    guard let id = uuid else { return }
    controller.request(CXTransaction(action: CXEndCallAction(call: id))) { _ in }
  }

  func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    audioDidActivate(audioSession)
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    if mode == "webrtc" {
      RTCAudioSession.sharedInstance().audioSessionDidDeactivate(audioSession)
      RTCAudioSession.sharedInstance().isAudioEnabled = false
    }
  }

  // MARK: The local engine's audio

  /// Starts 16 kHz mono capture, sent as `onPcm` events of 100 ms each (base64 Float32).
  func startCapture() throws {
    stopCapture()
    let engine = AVAudioEngine()
    let input = engine.inputNode
    // Apple's echo cancellation keeps the voice's own reply, on the speaker, out of the mic.
    try? input.setVoiceProcessingEnabled(true)
    let inputFormat = input.outputFormat(forBus: 0)
    guard let converter = AVAudioConverter(from: inputFormat, to: PersonalCall.pcmFormat) else {
      throw PersonalCallError.audio("no converter from \(inputFormat)")
    }
    input.installTap(onBus: 0, bufferSize: 4_096, format: inputFormat) { [weak self] buffer, _ in
      self?.convert(buffer, with: converter)
    }
    engine.attach(playerNode)
    engine.connect(playerNode, to: engine.mainMixerNode, format: nil)
    playerFormat = nil
    engine.prepare()
    try engine.start()
    self.engine = engine
  }

  private func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) {
    let ratio = PersonalCall.pcmFormat.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: PersonalCall.pcmFormat, frameCapacity: capacity)
    else { return }
    var fed = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if fed {
        status.pointee = .noDataNow
        return nil
      }
      fed = true
      status.pointee = .haveData
      return buffer
    }
    guard error == nil, let samples = out.floatChannelData?[0] else { return }
    let frames = Array(UnsafeBufferPointer(start: samples, count: Int(out.frameLength)))
    pcmQueue.async { [weak self] in
      guard let self else { return }
      self.pending.append(contentsOf: frames)
      while self.pending.count >= PersonalCall.chunkSamples {
        let chunk = Array(self.pending.prefix(PersonalCall.chunkSamples))
        self.pending.removeFirst(PersonalCall.chunkSamples)
        let data = chunk.withUnsafeBufferPointer { Data(buffer: $0) }
        self.emit("onPcm", ["pcm": data.base64EncodedString()])
      }
    }
  }

  private func stopCapture() {
    stopPlayback()
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
      if playerNode.engine === engine { engine.detach(playerNode) }
    }
    engine = nil
    pcmQueue.async { [weak self] in self?.pending.removeAll() }
  }

  /// Plays base64 MP3 through the capture engine (so echo cancellation hears it); `done` runs
  /// once, when it ends or is stopped.
  func play(mp3: String, done: @escaping () -> Void) {
    stopPlayback()
    guard let engine, let data = Data(base64Encoded: mp3) else { return done() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "t3-personal-call-\(UUID().uuidString).mp3")
    do {
      try data.write(to: url)
      let file = try AVAudioFile(forReading: url)
      if playerFormat != file.processingFormat {
        engine.disconnectNodeOutput(playerNode)
        engine.connect(playerNode, to: engine.mainMixerNode, format: file.processingFormat)
        playerFormat = file.processingFormat
      }
      var finished = false
      let finish: () -> Void = { [weak self] in
        DispatchQueue.main.async {
          guard !finished else { return }
          finished = true
          try? FileManager.default.removeItem(at: url)
          done()
        }
      }
      playDone = finish
      playerNode.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { _ in finish() }
      playerNode.play()
    } catch {
      try? FileManager.default.removeItem(at: url)
      done()
    }
  }

  func stopPlayback() {
    let finish = playDone
    playDone = nil
    if playerNode.engine != nil { playerNode.stop() }
    finish?()
  }

  /// The current audio route, for the call bar and for checking car audio.
  static func route() -> [String: String] {
    let route = AVAudioSession.sharedInstance().currentRoute
    return [
      "output": route.outputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ","),
      "input": route.inputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ","),
    ]
  }
}

enum PersonalCallError: Error {
  case audio(String)
}
