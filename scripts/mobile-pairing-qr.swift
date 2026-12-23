import AppKit
import CoreImage.CIFilterBuiltins
import Foundation

let input = FileHandle.standardInput.readDataToEndOfFile()
guard !input.isEmpty, input.count <= 4096 else { exit(1) }
let filter = CIFilter.qrCodeGenerator()
filter.message = input
filter.correctionLevel = "M"
guard let image = filter.outputImage,
      let cgImage = CIContext(options: [.useSoftwareRenderer: true]).createCGImage(image, from: image.extent),
      let png = NSBitmapImageRep(cgImage: cgImage).representation(using: .png, properties: [:]) else { exit(1) }
FileHandle.standardOutput.write(png)
