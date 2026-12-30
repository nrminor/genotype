export {
  readFile,
  readBytes,
  readString,
  readStream,
  type ReadOptions,
} from "../internal/read-fastq";
export {
  writeFile,
  writeToFileSystem,
  toBytes,
  type FileOptions,
  type Options as WriteOptions,
} from "../internal/write-fastq";
export { replaceBases, type Replacements } from "../internal/fastq-record";
