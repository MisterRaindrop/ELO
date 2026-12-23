import Foundation

// Ordering belongs to one connection generation; it is never persisted across
// launches or reused when pairing again, even with the same MacClient object.
struct WorkspaceResponseOrder {
    struct Request {
        let id: UInt64
        let acceptedAtStart: UInt64
    }
    private var issued: UInt64 = 0
    private var accepted: UInt64 = 0
    private var latestAcceptedRequest: UInt64 = 0
    private var stamp: MacWorkspaceStamp?
    private var retiredInstances: Set<String> = []

    mutating func begin() -> Request {
        issued += 1
        return Request(id: issued, acceptedAtStart: accepted)
    }
    func hasAcceptedResponse(since request: Request) -> Bool { accepted != request.acceptedAtStart }
    mutating func accept(_ incoming: MacWorkspaceStamp?, for request: Request) -> Bool {
        if let incoming {
            guard !incoming.instanceID.isEmpty, incoming.revision > 0 else { return false }
            if let stamp {
                if incoming.instanceID == stamp.instanceID {
                    guard incoming.revision > stamp.revision else { return false }
                } else {
                    // A new service instance may restart its counter. A late
                    // response from an older request must not switch us back.
                    guard !retiredInstances.contains(incoming.instanceID), request.id > latestAcceptedRequest else { return false }
                    retiredInstances.insert(stamp.instanceID)
                }
            }
            stamp = incoming
        } else {
            // Older bridges have no order marker. Only accept an uncontested
            // response, and never downgrade a connection that supplied stamps.
            guard stamp == nil, !hasAcceptedResponse(since: request) else { return false }
        }
        accepted += 1
        latestAcceptedRequest = max(latestAcceptedRequest, request.id)
        return true
    }
}
