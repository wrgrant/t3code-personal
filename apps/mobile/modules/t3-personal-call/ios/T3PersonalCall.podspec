Pod::Spec.new do |s|
  s.name = 'T3PersonalCall'
  s.version = '1.0.0'
  s.summary = 'T3 Personal voice calls: CallKit, incoming calls over PushKit, the call audio session, local-engine capture and playback.'
  s.author = 'T3 Personal'
  s.homepage = 'https://github.com/wrgrant/t3code-personal'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  # react-native-webrtc's WebRTC build: the call hands CallKit's audio session to it.
  s.dependency 'JitsiWebRTC'
  s.source_files = '*.swift'
  s.frameworks = 'AVFoundation', 'CallKit', 'PushKit'
end
