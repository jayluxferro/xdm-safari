//
//  SafariWebExtensionHandler.swift
//  XDM Safari Extension Extension
//

import AppKit
import SafariServices
import os.log

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    private let logger = OSLog(subsystem: "org.sperixlabs.xdm.extension", category: "NativeMessaging")

    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let messageKey = SFExtensionMessageKey
        let payload = item?.userInfo?[messageKey] as? [String: Any]
        let action = payload?["action"] as? String

        var reply: [String: Any] = ["ok": false]

        if action == "launchXDM" {
            let launched = launchXDMApp()
            reply = ["ok": launched]
            os_log("launchXDM native request completed: %{public}@", log: logger, type: .info, launched ? "ok" : "failed")
        } else {
            os_log("Unhandled native message action: %{public}@", log: logger, type: .debug, action ?? "<none>")
        }

        let response = NSExtensionItem()
        response.userInfo = [messageKey: reply]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

    private func launchXDMApp() -> Bool {
        if let launchURL = URL(string: "xdm-app://launch"),
           NSWorkspace.shared.open(launchURL) {
            return true
        }
        if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.xtremedownloadmanager.xdm") {
            let config = NSWorkspace.OpenConfiguration()
            NSWorkspace.shared.openApplication(at: appURL, configuration: config, completionHandler: nil)
            return true
        }
        return false
    }
}
