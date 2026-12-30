import { defineFunction } from "@aws-amplify/backend";

export const emptyRecordingApi = defineFunction({
    name: "empty-recording-api",
    entry: "./handler.ts",
    resourceGroupName: "data",
    timeoutSeconds: 15,
});
