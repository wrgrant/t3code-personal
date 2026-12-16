import ExpoModulesCore
import PushKit
import UIKit

/**
 PushKit for T3 Personal's incoming calls (README: phoneIncomingCalls). The fork server sends a
 VoIP push when an agent rings William; each push becomes a CallKit incoming call at once, as iOS
 requires (an app that receives a VoIP push and reports no call is killed, and after repeated
 misses stops getting them). The token goes to the server through the JS side
 (`apps/mobile/src/personal/incomingCall/`).

 The registry starts at launch from `PersonalVoipAppDelegate`, so a push that launches the app
 in the background is handled before any JavaScript runs. Builds without the `voip` background
 mode (upstream variants) never register.
 */
final class PersonalVoip: NSObject, PKPushRegistryDelegate {
  static let shared = PersonalVoip()

  private var registry: PKPushRegistry?
  private(set) var token: String?
  var onToken: ((String) -> Void)?

  static var enabled: Bool {
    let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
    return modes.contains("voip")
  }

  func start() {
    guard registry == nil, PersonalVoip.enabled else { return }
    let registry = PKPushRegistry(queue: .main)
    registry.delegate = self
    registry.desiredPushTypes = [.voIP]
    self.registry = registry
  }

  /// Which APNs environment this build's tokens belong to: development-signed builds carry a
  /// provisioning profile that says `development`; TestFlight and App Store builds use production.
  static var apsEnvironment: String {
    guard
      let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
      let data = try? Data(contentsOf: url),
      let text = String(data: data, encoding: .isoLatin1)
    else { return "production" }
    let pattern = "<key>aps-environment</key>\\s*<string>development</string>"
    return text.range(of: pattern, options: .regularExpression) == nil ? "production" : "sandbox"
  }

  func pushRegistry(
    _ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType
  ) {
    let token = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
    self.token = token
    onToken?(token)
  }

  func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
    token = nil
  }

  func pushRegistry(
    _ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload,
    for type: PKPushType, completion: @escaping () -> Void
  ) {
    guard type == .voIP else { return completion() }
    PersonalCallKit.shared.reportIncoming(
      IncomingRing(payload: payload.dictionaryPayload), done: completion)
  }
}

/// Starts PushKit as the app launches (expo-module.config.json's `appDelegateSubscribers`).
public class PersonalVoipAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    PersonalVoip.shared.start()
    return true
  }
}
