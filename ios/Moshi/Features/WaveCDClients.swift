import Foundation
import MoshiCore

@MainActor enum ArtifactsNotesClient {
    static func supportsArtifacts(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:artifacts-list")
    }

    static func supportsNotes(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:notes-list")
    }

    static func supportsNoteSave(_ store: WorkspaceStore) -> Bool {
        supportsNotes(store) && store.capabilities.contains("mobile:notes-save")
    }

    static func supportsNoteDelete(_ store: WorkspaceStore) -> Bool {
        supportsNotes(store) && store.capabilities.contains("mobile:notes-delete")
    }

    static func listArtifacts(store: WorkspaceStore, sessionID: String) async throws -> [ArtifactItem] {
        try await store.command(
            "mobile:artifacts-list", input: ["sessionId": .string(sessionID)], as: ArtifactsListResponse.self
        ).artifacts
    }

    static func listNotes(store: WorkspaceStore, projectPath: String? = nil) async throws -> [ProjectNote] {
        var input: [String: JSONValue] = [:]
        if let projectPath, !projectPath.isEmpty { input["projectPath"] = .string(projectPath) }
        return try await store.command(
            "mobile:notes-list", input: .object(input), as: ProjectNotesListResponse.self
        ).notes
    }

    static func saveNote(
        store: WorkspaceStore, id: String? = nil, projectPath: String, title: String, content: String,
        tags: [String] = [], sourceSessionId: String? = nil
    ) async throws -> ProjectNote {
        var input: [String: JSONValue] = [
            "projectPath": .string(projectPath), "title": .string(title), "content": .string(content),
            "tags": .array(tags.map(JSONValue.string)),
        ]
        if let id, !id.isEmpty { input["id"] = .string(id) }
        if let sourceSessionId, !sourceSessionId.isEmpty { input["sourceSessionId"] = .string(sourceSessionId) }
        return try await store.command(
            "mobile:notes-save", input: .object(input), as: ProjectNoteSaveResponse.self
        ).note
    }

    static func deleteNote(store: WorkspaceStore, id: String) async throws -> ProjectNoteDeleteResponse {
        try await store.command("mobile:notes-delete", input: ["id": .string(id)], as: ProjectNoteDeleteResponse.self)
    }
}

@MainActor enum EnvDoctorClient {
    static func supportsCliStatus(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:cli-status")
    }

    static func supportsCliUpdate(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:cli-update")
    }

    static func supportsDoctor(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:env-doctor")
    }

    static func cliStatus(store: WorkspaceStore) async throws -> CliStatusResponse {
        try await store.command("mobile:cli-status", input: .object([:]), as: CliStatusResponse.self)
    }

    static func updateCli(store: WorkspaceStore, toolId: String) async throws -> CliUpdateResponse {
        let client = store.macClient
        let instance = store.remoteInstanceID
        let requestID = UUID().uuidString
        for attempt in 0..<7 {
            guard client === store.macClient, instance == store.remoteInstanceID else { throw MacError.disconnected }
            try Task.checkCancellation()
            do {
                return try await store.command("mobile:cli-update", input: ["toolId": .string(toolId)], requestID: requestID,
                                               as: CliUpdateResponse.self)
            } catch let error as MacError where error.code == "operation_pending" && attempt < 6 {
                // The bridge can return a pending receipt while the desktop updater is still running.
                continue
            }
        }
        throw MacError.invalidResponse
    }

    static func doctor(store: WorkspaceStore) async throws -> EnvDoctorResponse {
        try await store.command("mobile:env-doctor", input: .object([:]), as: EnvDoctorResponse.self)
    }
}
