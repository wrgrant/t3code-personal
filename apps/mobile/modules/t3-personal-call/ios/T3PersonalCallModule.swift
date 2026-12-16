import AVFoundation
import CallKit
import ExpoModulesCore
import WebRTC

/**
 T3 Personal's voice call on iOS (apps/mobile/src/personal/voiceCall/).

 - CallKit (`PersonalCallKit`): the call is a system VoIP call, so it shows on the lock screen,
   in the Dynamic Island and in the car, routes to car and Bluetooth audio, and the system's
   hang-up and mute reach the app.
 - The audio session: CallKit activates it. In `webrtc` mode (the Codex and OpenAI engines) it is
   handed to react-native-webrtc's WebRTC in manual-audio mode; in `local` mode this module
   captures 16 kHz mono PCM (with Apple's echo cancellation) and plays the voice's MP3 replies.
 - Without CallKit (it refuses, as some simulators do) the module activates the session itself.
 - Incoming calls (README: phoneIncomingCalls): `PersonalVoip` turns an agent's VoIP push into a
   CallKit incoming call; this module hands the token and each ring's answer or end to JS, and
   `begin` with the ring's id adopts the answered call instead of starting an outgoing one.
 */
public class T3PersonalCallModule: Module {
  private lazy var call = PersonalCall { [weak self] name, body in
    self?.sendEvent(name, body)
  }

  public func definition() -> ModuleDefinition {
    Name("T3PersonalCall")
    Events(
      "onAudioActive", "onEnded", "onMuted", "onPcm", "onVoipToken", "onIncomingAnswered",
      "onIncomingEnded")

    OnCreate {
      PersonalVoip.shared.start()
      PersonalVoip.shared.onToken = { [weak self] token in
        self?.sendEvent("onVoipToken", ["token": token])
      }
    }

    // Until JS listens, ends wait in PersonalCallKit (takeIncomingEvents) instead of being dropped.
    OnStartObserving("onIncomingEnded") {
      let handlers = PersonalCallKit.IncomingHandlers(
        answered: { [weak self] ring in self?.sendEvent("onIncomingAnswered", ring.body) },
        ended: { [weak self] ring, reason in
          var body = ring.body
          body["end"] = reason
          self?.sendEvent("onIncomingEnded", body)
        },
        isListening: true
      )
      DispatchQueue.main.async { PersonalCallKit.shared.incoming = handlers }
    }

    OnStopObserving("onIncomingEnded") {
      DispatchQueue.main.async { PersonalCallKit.shared.incoming = PersonalCallKit.IncomingHandlers() }
    }

    OnDestroy {
      PersonalVoip.shared.onToken = nil
      PersonalCallKit.shared.incoming = PersonalCallKit.IncomingHandlers()
    }

    /// The VoIP token to register with the server, or nil before PushKit has one.
    AsyncFunction("voipRegistration") { () -> [String: String]? in
      guard let token = PersonalVoip.shared.token else { return nil }
      return [
        "token": token,
        "apsEnvironment": PersonalVoip.apsEnvironment,
        "bundleId": Bundle.main.bundleIdentifier ?? "",
      ]
    }.runOnQueue(.main)

    /// What happened to rings before JS listened: an answered ring waiting for its call, and ends.
    AsyncFunction("takeIncomingEvents") { () -> [String: Any] in
      var result: [String: Any] = [
        "ended": PersonalCallKit.shared.takeUnreportedEnds().map { ring, reason in
          var body = ring.body
          body["end"] = reason
          return body
        }
      ]
      if let ring = PersonalCallKit.shared.pendingAnswered { result["answered"] = ring.body }
      return result
    }.runOnQueue(.main)

    /// Hangs up an answered ring whose voice call couldn't start; nothing once a call adopted it.
    AsyncFunction("endAnsweredRing") { (ringId: String) in
      PersonalCallKit.shared.endAnswered(ringId: ringId)
    }.runOnQueue(.main)

    AsyncFunction("begin") { (title: String, mode: String, ringId: String?, promise: Promise) in
      self.call.begin(title: title, mode: mode, ringId: ringId) { callKit, callKitError in
        var result: [String: Any] = ["callKit": callKit]
        if let callKitError { result["callKitError"] = callKitError }
        promise.resolve(result)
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

final class PersonalCall: NSObject {
  private let emit: (String, [String: Any]) -> Void
  private let callKitCalls = PersonalCallKit.shared
  private var uuid: UUID?
  private var mode = "webrtc"
  private var callKit = false
  private var callKitError: String?
  private var onReady: ((Bool, String?) -> Void)?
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
    super.init()
    callKitCalls.handlers = PersonalCallKit.Handlers(
      configureAudio: { PersonalCallKit.configureCallAudio() },
      didActivate: { [weak self] session in self?.audioDidActivate(session) },
      didDeactivate: { [weak self] session in self?.audioDidDeactivate(session) },
      endedBySystem: { [weak self] id in
        guard let self, self.uuid == id else { return }
        self.tearDown(reportEnd: true)
      },
      muted: { [weak self] id, muted in
        guard let self, self.uuid == id else { return }
        self.emit("onMuted", ["muted": muted])
      }
    )
  }

  // MARK: The call

  /// Starts the system call and calls `ready` once its audio session is active, with whether
  /// CallKit carries the call and, if not, why. With `ringId`, the call is the incoming one
  /// William answered for that ring: it is adopted, not started.
  func begin(
    title: String, mode: String, ringId: String? = nil, ready: @escaping (Bool, String?) -> Void
  ) {
    if uuid != nil { finish() }
    self.mode = mode
    audioActive = false
    callKitError = nil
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
    if let ringId, let ring = callKitCalls.takeAnswered(ringId: ringId) {
      uuid = ring.id
      callKit = true
      // CallKit activates the session after the answer, often before JS gets here.
      if callKitCalls.audioActive {
        audioDidActivate(AVAudioSession.sharedInstance())
      } else {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
          guard let self, self.uuid == ring.id, !self.audioActive else { return }
          NSLog("[T3PersonalCall] CallKit didn't activate audio in 3 s; activating it directly")
          self.activateWithoutCallKit()
        }
      }
      return
    }
    callKitCalls.startOutgoing(id: id, title: title) { [weak self] error in
      guard let self, self.uuid == id else { return }
      if let error {
        // Without CallKit the call still works, with only the mic indicator on the lock screen.
        NSLog("[T3PersonalCall] CallKit refused the call: %@", error)
        self.callKit = false
        self.callKitError = error
        self.activateWithoutCallKit()
        return
      }
      self.callKit = true
      // CallKit activates the session shortly; don't hold the call if it never says so.
      DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
        guard let self, self.uuid == id, !self.audioActive else { return }
        NSLog("[T3PersonalCall] CallKit didn't activate audio in 3 s; activating it directly")
        self.activateWithoutCallKit()
      }
    }
  }

  func connected() {
    guard let uuid, callKit else { return }
    callKitCalls.reportConnected(uuid)
  }

  /// Ends the call from the app (hang-up, idle timeout, a failure).
  func finish() {
    guard let id = uuid else { return }
    if callKit {
      callKitCalls.end(id) { [weak self] in
        guard let self, self.uuid == id else { return }
        self.tearDown(reportEnd: false)
      }
      // PersonalCallKit reports only system ends back, so the app's own end tears down here.
      tearDown(reportEnd: false)
    } else {
      tearDown(reportEnd: false)
    }
  }

  func requestMuted(_ muted: Bool) {
    guard let uuid, callKit else { return }
    callKitCalls.setMuted(uuid, muted)
  }

  private func activateWithoutCallKit() {
    PersonalCallKit.configureCallAudio()
    try? AVAudioSession.sharedInstance().setActive(true)
    audioDidActivate(AVAudioSession.sharedInstance())
  }

  private func audioDidActivate(_ session: AVAudioSession) {
    guard uuid != nil, !audioActive else { return }
    audioActive = true
    if mode == "webrtc" {
      RTCAudioSession.sharedInstance().audioSessionDidActivate(session)
      RTCAudioSession.sharedInstance().isAudioEnabled = true
    }
    var body: [String: Any] = ["callKit": callKit, "route": PersonalCall.route()]
    if let callKitError { body["callKitError"] = callKitError }
    emit("onAudioActive", body)
    let ready = onReady
    onReady = nil
    ready?(callKit, callKitError)
  }

  private func audioDidDeactivate(_ session: AVAudioSession) {
    if mode == "webrtc" {
      RTCAudioSession.sharedInstance().audioSessionDidDeactivate(session)
      RTCAudioSession.sharedInstance().isAudioEnabled = false
    }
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
    ready?(callKit, callKitError)
    if wasCall && reportEnd { emit("onEnded", ["reason": "system"]) }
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
