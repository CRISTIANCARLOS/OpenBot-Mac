import Foundation
import Vision
import CoreML
import Speech
import PDFKit
import ImageIO
import CoreGraphics
import AppKit

struct ErrorOutput: Encodable {
    let ok: Bool
    let error: String
}

struct OcrOutput: Encodable {
    let ok: Bool
    let mode: String
    let text: String
    let lineCount: Int
    let labels: [String]
    let elapsedMs: Int
    let error: String?
}

struct PdfOutput: Encodable {
    let ok: Bool
    let mode: String
    let text: String
    let pageCount: Int
    let elapsedMs: Int
    let error: String?
}

struct SpeechOutput: Encodable {
    let ok: Bool
    let mode: String
    let text: String?
    let onDevice: Bool?
    let elapsedMs: Int?
    let error: String?
}

func emitJSON<T: Encodable>(_ value: T) -> Never {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(value), let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"error\":\"json_encode_failed\"}")
    }
    fflush(stdout)
    _exit(0)
}

func nowMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000.0)
}

final class Box<T>: @unchecked Sendable {
    var value: T
    init(_ value: T) {
        self.value = value
    }
}

func configureCpuComputeDevice(_ request: VNRequest) {
    if #available(macOS 14.0, *) {
        if let cpuDevice = MLComputeDevice.allComputeDevices.first(where: {
            if case .cpu = $0 { return true }
            return false
        }) {
            request.setComputeDevice(cpuDevice, for: .main)
            request.setComputeDevice(cpuDevice, for: .postProcessing)
        }
    }
}

func runOcr(imagePath: String) -> Never {
    let start = nowMs()
    let fileURL = URL(fileURLWithPath: imagePath)
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        emitJSON(OcrOutput(
            ok: false,
            mode: "ocr",
            text: "",
            lineCount: 0,
            labels: [],
            elapsedMs: Int(nowMs() - start),
            error: "file_not_found"
        ))
    }

    guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        emitJSON(OcrOutput(
            ok: false,
            mode: "ocr",
            text: "",
            lineCount: 0,
            labels: [],
            elapsedMs: Int(nowMs() - start),
            error: "invalid_image"
        ))
    }

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    let textRequest = VNRecognizeTextRequest()
    textRequest.recognitionLevel = .accurate
    textRequest.usesLanguageCorrection = true
    textRequest.recognitionLanguages = ["pt-BR", "en-US", "es-ES"]
    configureCpuComputeDevice(textRequest)

    do {
        try handler.perform([textRequest])
    } catch {
        emitJSON(OcrOutput(
            ok: false,
            mode: "ocr",
            text: "",
            lineCount: 0,
            labels: [],
            elapsedMs: Int(nowMs() - start),
            error: error.localizedDescription
        ))
    }

    var lines: [String] = []
    if let observations = textRequest.results {
        for obs in observations {
            if let top = obs.topCandidates(1).first {
                let candidate = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                if !candidate.isEmpty {
                    lines.append(candidate)
                }
            }
        }
    }

    let joinedText = lines.joined(separator: "\n")

    let labelsBox = Box<[String]>([])
    let classifySem = DispatchSemaphore(value: 0)
    DispatchQueue.global(qos: .userInitiated).async {
        let classifyHandler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        let classifyRequest = VNClassifyImageRequest()
        configureCpuComputeDevice(classifyRequest)
        if (try? classifyHandler.perform([classifyRequest])) != nil,
           let classObs = classifyRequest.results {
            let topLabels = classObs
                .filter { $0.confidence >= 0.25 }
                .prefix(3)
                .map { $0.identifier }
            labelsBox.value = Array(topLabels)
        }
        classifySem.signal()
    }
    _ = classifySem.wait(timeout: .now() + 0.15)

    emitJSON(OcrOutput(
        ok: true,
        mode: "ocr",
        text: joinedText,
        lineCount: lines.count,
        labels: labelsBox.value,
        elapsedMs: Int(nowMs() - start),
        error: nil
    ))
}

func runPdf(pdfPath: String) -> Never {
    let start = nowMs()
    let fileURL = URL(fileURLWithPath: pdfPath)
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        emitJSON(PdfOutput(
            ok: false,
            mode: "pdf",
            text: "",
            pageCount: 0,
            elapsedMs: Int(nowMs() - start),
            error: "file_not_found"
        ))
    }

    guard let doc = PDFDocument(url: fileURL) else {
        emitJSON(PdfOutput(
            ok: false,
            mode: "pdf",
            text: "",
            pageCount: 0,
            elapsedMs: Int(nowMs() - start),
            error: "invalid_pdf"
        ))
    }

    let totalPages = doc.pageCount
    let maxPages = min(totalPages, 5)
    var extractedChunks: [String] = []
    var currentLength = 0

    if maxPages > 0 {
        for idx in 0..<maxPages {
            if let page = doc.page(at: idx), let pageText = page.string {
                let trimmed = pageText.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    extractedChunks.append(trimmed)
                    currentLength += trimmed.count
                    if currentLength >= 3000 {
                        break
                    }
                }
            }
        }
    }

    var combined = extractedChunks.joined(separator: "\n")
    if combined.count > 3000 {
        combined = String(combined.prefix(3000))
    }

    emitJSON(PdfOutput(
        ok: true,
        mode: "pdf",
        text: combined,
        pageCount: totalPages,
        elapsedMs: Int(nowMs() - start),
        error: nil
    ))
}

func recognizeAudioOnce(
    recognizer: SFSpeechRecognizer,
    fileURL: URL,
    onDevice: Bool,
    timeoutSeconds: TimeInterval
) -> (text: String?, error: String?) {
    let request = SFSpeechURLRecognitionRequest(url: fileURL)
    request.requiresOnDeviceRecognition = onDevice
    request.shouldReportPartialResults = true

    var finished = false
    var bestText: String? = nil
    var lastError: String? = nil

    let task = recognizer.recognitionTask(with: request) { result, error in
        if let result = result {
            let str = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
            if !str.isEmpty {
                bestText = str
            }
            if result.isFinal {
                finished = true
            }
        }
        if let error = error {
            lastError = error.localizedDescription
            finished = true
        }
    }

    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while !finished && Date() < deadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }

    if !finished {
        task.cancel()
        if bestText == nil {
            lastError = lastError ?? "speech_timeout"
        }
    }

    return (bestText, lastError)
}

func runSpeech(audioPath: String, localeId: String) -> Never {
    let start = nowMs()
    let fileURL = URL(fileURLWithPath: audioPath)
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        emitJSON(SpeechOutput(
            ok: false,
            mode: "speech",
            text: nil,
            onDevice: nil,
            elapsedMs: Int(nowMs() - start),
            error: "file_not_found"
        ))
    }

    let status = SFSpeechRecognizer.authorizationStatus()
    if status == .denied || status == .restricted {
        emitJSON(SpeechOutput(
            ok: false,
            mode: "speech",
            text: nil,
            onDevice: nil,
            elapsedMs: Int(nowMs() - start),
            error: "speech_authorization_\(status == .denied ? "denied" : "restricted")"
        ))
    }

    if status == .notDetermined {
        var authFinished = false
        var grantedStatus: SFSpeechRecognizerAuthorizationStatus = .notDetermined
        SFSpeechRecognizer.requestAuthorization { newStatus in
            grantedStatus = newStatus
            authFinished = true
        }
        let authDeadline = Date().addingTimeInterval(2.5)
        while !authFinished && Date() < authDeadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        if grantedStatus == .denied || grantedStatus == .restricted {
            emitJSON(SpeechOutput(
                ok: false,
                mode: "speech",
                text: nil,
                onDevice: nil,
                elapsedMs: Int(nowMs() - start),
                error: "speech_authorization_denied"
            ))
        }
    }

    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)) ?? SFSpeechRecognizer(locale: Locale(identifier: "pt-BR")) else {
        emitJSON(SpeechOutput(
            ok: false,
            mode: "speech",
            text: nil,
            onDevice: nil,
            elapsedMs: Int(nowMs() - start),
            error: "recognizer_unavailable"
        ))
    }

    if recognizer.supportsOnDeviceRecognition {
        let onDeviceResult = recognizeAudioOnce(
            recognizer: recognizer,
            fileURL: fileURL,
            onDevice: true,
            timeoutSeconds: 8.0
        )
        if let text = onDeviceResult.text, !text.isEmpty {
            emitJSON(SpeechOutput(
                ok: true,
                mode: "speech",
                text: text,
                onDevice: true,
                elapsedMs: Int(nowMs() - start),
                error: nil
            ))
        }
    }

    let fallbackResult = recognizeAudioOnce(
        recognizer: recognizer,
        fileURL: fileURL,
        onDevice: false,
        timeoutSeconds: 10.0
    )
    if let text = fallbackResult.text, !text.isEmpty {
        emitJSON(SpeechOutput(
            ok: true,
            mode: "speech",
            text: text,
            onDevice: false,
            elapsedMs: Int(nowMs() - start),
            error: nil
        ))
    }

    emitJSON(SpeechOutput(
        ok: false,
        mode: "speech",
        text: nil,
        onDevice: nil,
        elapsedMs: Int(nowMs() - start),
        error: fallbackResult.error ?? "empty_transcription"
    ))
}

func runRenderImage(outputPath: String, text: String) -> Never {
    let width = 900
    let height = 260
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: width,
        pixelsHigh: height,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else {
        emitJSON(ErrorOutput(ok: false, error: "bitmap_init_failed"))
    }

    NSGraphicsContext.saveGraphicsState()
    if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
        NSGraphicsContext.current = ctx
        NSColor.white.setFill()
        NSBezierPath(rect: NSRect(x: 0, y: 0, width: width, height: height)).fill()

        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.boldSystemFont(ofSize: 38),
            .foregroundColor: NSColor.black
        ]
        let nsStr = NSString(string: text)
        nsStr.draw(in: NSRect(x: 36, y: 80, width: width - 72, height: height - 100), withAttributes: attrs)
    }
    NSGraphicsContext.restoreGraphicsState()

    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        emitJSON(ErrorOutput(ok: false, error: "png_encode_failed"))
    }
    do {
        try pngData.write(to: URL(fileURLWithPath: outputPath))
        emitJSON(["ok": true])
    } catch {
        emitJSON(ErrorOutput(ok: false, error: error.localizedDescription))
    }
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    emitJSON(ErrorOutput(ok: false, error: "usage: openbot-mac-media <ocr|pdf|speech> <filePath> [--locale pt-BR]"))
}

let subcommand = args[1].lowercased()
let targetPath = args[2]

switch subcommand {
case "ocr":
    runOcr(imagePath: targetPath)
case "pdf":
    runPdf(pdfPath: targetPath)
case "speech":
    var locale = "pt-BR"
    if args.count >= 5 && args[3] == "--locale" {
        locale = args[4]
    } else if args.count >= 4 && !args[3].hasPrefix("--") {
        locale = args[3]
    }
    runSpeech(audioPath: targetPath, localeId: locale)
case "render-image":
    let text = args.count >= 4 ? args[3] : "COMPROVANTE PIX R$ 250,00"
    runRenderImage(outputPath: targetPath, text: text)
default:
    emitJSON(ErrorOutput(ok: false, error: "unknown_subcommand_\(subcommand)"))
}
