#include "bindings/bindings.h"
#import <Foundation/Foundation.h>

int main(int argc, char * argv[]) {
	// The app keeps its client in the folder it shares with its widgets, its App Group (the device's key is in the
	// keychain, shared as the notification extension reads it). iOS gives that folder
	// only to an app signed with the group; without it, the app keeps its client in its own (`client::phone_home`).
	NSString *group = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"AppGroup"];
	NSURL *shared = group ? [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:group] : nil;
	if (shared) setenv("ONE_HOME", shared.path.fileSystemRepresentation, 1);
	// Its widgets are drawn again as it opens and as it's left (Widgets.swift).
	[NSClassFromString(@"OneWidgets") performSelector:@selector(follow)];
	ffi::start_app();
	return 0;
}
