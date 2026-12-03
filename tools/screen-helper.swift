// Screen helper for sharing the screen in WhatsApp calls (built by src/screen.js on first use).
//   screen-helper list                         -> JSON: the screens and windows that can be shared, with small previews
//   screen-helper stream display|window <id> [maxWidth] [fps] [quality]
//                                              -> pictures on stdout: 4-byte big-endian length, then a JPEG; repeated
// Uses macOS ScreenCaptureKit. The tracker's own window is left out of whole-screen shares, so the other side
// never sees the call (and themselves) inside the shared screen.
import AppKit
import CoreImage
import Foundation
import ScreenCaptureKit

setvbuf(stdout, nil, _IONBF, 0)
signal(SIGPIPE, SIG_DFL)
let args = CommandLine.arguments
let ownBundle = "local.miriamweiss.appointment-tracker"
let ciContext = CIContext()
let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!

func fail(_ s: String) -> Never {
    FileHandle.standardError.write((s + "\n").data(using: .utf8)!)
    exit(1)
}

func jpeg(_ img: CIImage, _ quality: Double) -> Data? {
    let key = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
    return ciContext.jpegRepresentation(of: img, colorSpace: sRGB, options: [key: quality])
}

func isOwn(_ app: SCRunningApplication?) -> Bool { (app?.bundleIdentifier ?? "").hasPrefix(ownBundle) }

func shareableWindows(_ c: SCShareableContent) -> [SCWindow] {
    c.windows.filter { w in
        w.windowLayer == 0 && w.isOnScreen && w.frame.width >= 160 && w.frame.height >= 100 && !isOwn(w.owningApplication)
            && !(w.owningApplication?.applicationName ?? "").isEmpty
            && !["Window Server", "Dock", "Control Center", "Notification Center", "Spotlight"].contains(w.owningApplication?.applicationName ?? "")
    }
}

func preview(_ filter: SCContentFilter, _ w: CGFloat, _ h: CGFloat) async -> String? {
    let cfg = SCStreamConfiguration()
    let k = min(1, 360 / max(w, 1))
    cfg.width = max(2, Int(w * k))
    cfg.height = max(2, Int(h * k))
    cfg.showsCursor = false
    guard let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else { return nil }
    return jpeg(CIImage(cgImage: img), 0.6)?.base64EncodedString()
}

func list() async {
    do {
        let c = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let own = c.applications.filter { isOwn($0) }
        var out: [[String: Any]] = []
        for (i, d) in c.displays.enumerated() {
            let f = SCContentFilter(display: d, excludingApplications: own, exceptingWindows: [])
            var o: [String: Any] = ["kind": "display", "id": d.displayID, "n": i + 1, "count": c.displays.count, "w": d.width, "h": d.height]
            if let t = await preview(f, CGFloat(d.width), CGFloat(d.height)) { o["thumb"] = t }
            out.append(o)
        }
        for w in shareableWindows(c) {
            let f = SCContentFilter(desktopIndependentWindow: w)
            var o: [String: Any] = ["kind": "window", "id": w.windowID, "app": w.owningApplication?.applicationName ?? "",
                                    "title": w.title ?? "", "w": Int(w.frame.width), "h": Int(w.frame.height)]
            if let t = await preview(f, w.frame.width, w.frame.height) { o["thumb"] = t }
            out.append(o)
        }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: out))
        exit(0)
    } catch { fail("list failed: \(error)") }
}

final class Sender: NSObject, SCStreamOutput, SCStreamDelegate {
    let quality: Double
    init(quality: Double) { self.quality = quality }
    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid,
              let att = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = att.first?[.status] as? Int, raw == SCFrameStatus.complete.rawValue,
              let pb = sb.imageBuffer, let data = jpeg(CIImage(cvPixelBuffer: pb), quality) else { return }
        var n = UInt32(data.count).bigEndian
        FileHandle.standardOutput.write(Data(bytes: &n, count: 4) + data)
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { fail("capture stopped: \(error)") }
}

var running: (SCStream, Sender)?

func stream(kind: String, id: UInt32, maxWidth: Int, fps: Int, quality: Double) async {
    do {
        let c = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: kind != "window")
        let filter: SCContentFilter
        var size: CGSize
        if kind == "window" {
            guard let w = c.windows.first(where: { $0.windowID == id }) else { fail("window not found") }
            filter = SCContentFilter(desktopIndependentWindow: w)
            size = w.frame.size
        } else {
            guard let d = c.displays.first(where: { $0.displayID == id }) ?? c.displays.first else { fail("no screen") }
            filter = SCContentFilter(display: d, excludingApplications: c.applications.filter { isOwn($0) }, exceptingWindows: [])
            size = CGSize(width: d.width, height: d.height)
        }
        let scale = max(CGFloat(filter.pointPixelScale), NSScreen.screens.map { $0.backingScaleFactor }.max() ?? 1)
        let k = min(1, CGFloat(maxWidth) / max(size.width * scale, 1))
        let cfg = SCStreamConfiguration()
        cfg.width = max(2, Int(size.width * scale * k) & ~1)
        cfg.height = max(2, Int(size.height * scale * k) & ~1)
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        cfg.showsCursor = true
        cfg.scalesToFit = true
        cfg.preservesAspectRatio = true
        cfg.queueDepth = 4
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        let sender = Sender(quality: quality)
        let s = SCStream(filter: filter, configuration: cfg, delegate: sender)
        try s.addStreamOutput(sender, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
        try await s.startCapture()
        running = (s, sender)
        FileHandle.standardError.write("capturing \(kind) \(id) at \(cfg.width)x\(cfg.height)\n".data(using: .utf8)!)
    } catch { fail("capture failed: \(error)") }
}

_ = NSApplication.shared // ScreenCaptureKit needs a connection to the window server
Task {
    if args.count >= 2 && args[1] == "list" {
        await list()
    } else if args.count >= 4 && args[1] == "stream" {
        await stream(kind: args[2], id: UInt32(args[3]) ?? 0,
                     maxWidth: args.count > 4 ? Int(args[4]) ?? 1920 : 1920,
                     fps: args.count > 5 ? Int(args[5]) ?? 15 : 15,
                     quality: args.count > 6 ? Double(args[6]) ?? 0.8 : 0.8)
    } else {
        fail("usage: screen-helper list | stream display|window <id> [maxWidth] [fps] [quality]")
    }
}
RunLoop.main.run()
