import MetalKit
import SwiftUI
import UIKit

@main
struct OneApp: App {
    var body: some Scene {
        WindowGroup {
            BloodSurfaceView()
                .ignoresSafeArea()
        }
    }
}

private struct BloodSurfaceView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> BloodSurfaceViewController {
        BloodSurfaceViewController()
    }

    func updateUIViewController(_ uiViewController: BloodSurfaceViewController, context: Context) {}
}

final class BloodSurfaceViewController: UIViewController, MTKViewDelegate {
    private var handle: UInt64 = 0
    private var metalView: MTKView?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let mtk = MTKView(frame: view.bounds, device: MTLCreateSystemDefaultDevice())
        mtk.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        mtk.colorPixelFormat = .bgra8Unorm
        mtk.clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
        mtk.isPaused = false
        mtk.enableSetNeedsDisplay = false
        mtk.delegate = self
        view.addSubview(mtk)
        metalView = mtk

        let seed = Array("ios".utf8)
        handle = seed.withUnsafeBufferPointer { buf in
            blood_ios_open(buf.baseAddress, buf.count)
        }
    }

    deinit {
        if handle != 0 {
            _ = blood_ios_close(handle)
            handle = 0
        }
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        guard handle != 0 else { return }
        let scale = max(UIScreen.main.scale, 1.0)
        let w = Int32((size.width / scale) * 16.0)
        let h = Int32((size.height / scale) * 16.0)
        let now = DispatchTime.now().uptimeNanoseconds
        _ = blood_ios_event(handle, 1, 0, w, h, now, UIAccessibility.isReduceMotionEnabled, nil, 0)
    }

    func draw(in view: MTKView) {
        guard handle != 0 else { return }
        let now = DispatchTime.now().uptimeNanoseconds
        _ = blood_ios_event(handle, 0, 0, 0, 0, now, UIAccessibility.isReduceMotionEnabled, nil, 0)
    }
}
