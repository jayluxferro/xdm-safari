//
//  ViewController.swift
//  XDM Safari Extension
//

import Cocoa
import SafariServices.SFSafariApplication
import SafariServices.SFSafariExtensionManager

let appName = "XDM for Safari"
let extensionBundleIdentifier = "org.sperixlabs.xdm.extension"

class ViewController: NSViewController {

    @IBOutlet var appNameLabel: NSTextField!

    override func viewDidLoad() {
        super.viewDidLoad()
        self.appNameLabel.stringValue = appName
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { (state, error) in
            guard let state = state, error == nil else {
                return
            }

            DispatchQueue.main.async {
                if state.isEnabled {
                    self.appNameLabel.stringValue = "\(appName) is currently on. Make sure “Always Allow on Every Website” is enabled in Safari Extensions settings, and that XDM 9.0.9+ is running."
                } else {
                    self.appNameLabel.stringValue = "\(appName) is currently off. Turn it on in Safari Extensions settings and choose “Always Allow on Every Website”."
                }
            }
        }
    }

    @IBAction func openSafariExtensionPreferences(_ sender: AnyObject?) {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { error in
            guard error == nil else {
                return
            }

            DispatchQueue.main.async {
                NSApplication.shared.terminate(nil)
            }
        }
    }

}
