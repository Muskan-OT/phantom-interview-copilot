// Captures macOS system audio via ScreenCaptureKit and writes raw PCM to stdout:
// 24 kHz, 16-bit signed little-endian, 2 channels interleaved (format expected by src/utils/gemini.js).
import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit

let outSampleRate: Double = 24000
let outChannels: AVAudioChannelCount = 2

func log(_ msg: String) {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
}

final class AudioDumper: NSObject, SCStreamOutput, SCStreamDelegate {
    private var stream: SCStream?
    private var converter: AVAudioConverter?
    private let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: outSampleRate, channels: outChannels, interleaved: true)!
    private let stdout = FileHandle.standardOutput

    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first else { throw NSError(domain: "SystemAudioDump", code: 1, userInfo: [NSLocalizedDescriptionKey: "No display found"]) }

        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48000
        config.channelCount = 2
        // Video is mandatory for SCStream; keep it tiny and slow.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: DispatchQueue(label: "audio"))
        try await stream.startCapture()
        self.stream = stream
        log("SystemAudioDump: capture started")
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid, let desc = sampleBuffer.formatDescription,
              let asbd = desc.audioStreamBasicDescription else { return }

        var asbdCopy = asbd
        guard let inFormat = AVAudioFormat(streamDescription: &asbdCopy) else { return }
        let frames = AVAudioFrameCount(sampleBuffer.numSamples)
        guard frames > 0, let inBuffer = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: frames) else { return }
        inBuffer.frameLength = frames
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(frames), into: inBuffer.mutableAudioBufferList)
        guard status == noErr else { return }

        if converter == nil || converter?.inputFormat != inFormat {
            converter = AVAudioConverter(from: inFormat, to: outFormat)
        }
        guard let converter = converter else { return }

        let outCapacity = AVAudioFrameCount(Double(frames) * outSampleRate / inFormat.sampleRate) + 16
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: outCapacity) else { return }

        var consumed = false
        var error: NSError?
        converter.convert(to: outBuffer, error: &error) { _, inputStatus in
            if consumed {
                inputStatus.pointee = .noDataNow
                return nil
            }
            consumed = true
            inputStatus.pointee = .haveData
            return inBuffer
        }
        if let error = error {
            log("SystemAudioDump: convert error \(error)")
            return
        }

        let byteCount = Int(outBuffer.frameLength) * Int(outChannels) * 2
        guard byteCount > 0, let ptr = outBuffer.int16ChannelData?[0] else { return }
        stdout.write(Data(bytes: ptr, count: byteCount))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("SystemAudioDump: stream stopped: \(error.localizedDescription)")
        exit(1)
    }
}

signal(SIGPIPE, SIG_IGN)
let dumper = AudioDumper()
Task {
    do {
        try await dumper.start()
    } catch {
        log("SystemAudioDump: failed to start: \(error.localizedDescription)")
        exit(1)
    }
}
RunLoop.main.run()
