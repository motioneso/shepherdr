// Raw microphone and speaker for the call on macOS (the Linux call uses pw-record and pw-play).
//   herdr-audio rec  [rate]   writes 16-bit mono PCM from the default microphone to stdout
//   herdr-audio play [rate]   plays 16-bit mono PCM read from stdin
// Built on first use by mods/chat/voice.ts: swiftc -O herdr-audio.swift -o herdr-audio

import AVFoundation
import Foundation

let args = CommandLine.arguments
guard args.count >= 2, args[1] == "rec" || args[1] == "play" else {
  FileHandle.standardError.write(Data("usage: herdr-audio rec|play [rate]\n".utf8))
  exit(2)
}
let rate = args.count > 2 ? Double(args[2]) ?? 16000 : 16000
let wire = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true)!
let engine = AVAudioEngine()
setvbuf(stdout, nil, _IONBF, 0)

if args[1] == "rec" {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .notDetermined:
    let sem = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { _ in sem.signal() }
    sem.wait()
  default: break
  }
  guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
    FileHandle.standardError.write(Data("microphone access is not allowed\n".utf8))
    exit(3)
  }
  let input = engine.inputNode
  let inFormat = input.outputFormat(forBus: 0)
  guard let conv = AVAudioConverter(from: inFormat, to: wire) else { exit(4) }
  input.installTap(onBus: 0, bufferSize: 1600, format: inFormat) { buf, _ in
    let cap = AVAudioFrameCount(Double(buf.frameLength) * rate / inFormat.sampleRate) + 16
    guard let out = AVAudioPCMBuffer(pcmFormat: wire, frameCapacity: cap) else { return }
    var given = false
    var err: NSError?
    conv.convert(to: out, error: &err) { _, status in
      if given { status.pointee = .noDataNow; return nil }
      given = true
      status.pointee = .haveData
      return buf
    }
    if err == nil, out.frameLength > 0, let p = out.int16ChannelData?[0] {
      FileHandle.standardOutput.write(Data(bytes: p, count: Int(out.frameLength) * 2))
    }
  }
  do { try engine.start() } catch {
    FileHandle.standardError.write(Data("microphone did not start: \(error)\n".utf8))
    exit(5)
  }
  dispatchMain()
} else {
  let node = AVAudioPlayerNode()
  engine.attach(node)
  let outFormat = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
  engine.connect(node, to: engine.mainMixerNode, format: outFormat)
  do { try engine.start() } catch {
    FileHandle.standardError.write(Data("speaker did not start: \(error)\n".utf8))
    exit(5)
  }
  node.play()
  DispatchQueue.global().async {
    var rest = Data()
    while true {
      let chunk = FileHandle.standardInput.availableData
      if chunk.isEmpty { break }
      rest.append(chunk)
      let n = rest.count / 2
      if n == 0 { continue }
      guard let buf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: AVAudioFrameCount(n)) else { continue }
      buf.frameLength = AVAudioFrameCount(n)
      rest.withUnsafeBytes { raw in
        let s = raw.bindMemory(to: Int16.self)
        for i in 0..<n { buf.floatChannelData![0][i] = Float(s[i]) / 32768 }
      }
      rest = rest.subdata(in: (n * 2)..<rest.count)
      node.scheduleBuffer(buf, completionHandler: nil)
    }
    exit(0)
  }
  dispatchMain()
}
