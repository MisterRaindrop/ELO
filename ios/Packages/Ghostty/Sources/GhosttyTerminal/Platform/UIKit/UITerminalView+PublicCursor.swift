//
//  UITerminalView+PublicCursor.swift
//  libghostty-spm
//

#if canImport(UIKit)
    import CoreGraphics
    import UIKit

    public extension UITerminalView {
        /// The bottom edge of the cursor's cell, in this view's points; nil
        /// before the surface exists. A host that slides the terminal up for
        /// the keyboard, instead of resizing it, reads it to keep the cursor
        /// in sight.
        var cursorBottom: CGFloat? {
            guard let surface else { return nil }
            let point = surface.imePoint()
            guard point.height > 0 else { return nil }
            return CGFloat(point.y)
        }
    }
#endif
