#include <pandolab/webstorage.h>
#include <pandolab/webtext.h>
#include <algorithm>
#include <set>
#include <zlib.h>

namespace pandolab::projectcodec {
namespace {
using V = codecjson::Value;
void require(bool value, const std::string& code, const std::string& detail) {
    if (!value)throw TimelineError(code, detail);
}
const V& field(const V& value, const char* key) {
    require(value.kind==V::Object&&value.object.count(key),"PL-SCHEMA-FIELD", std::string("Missing storage field: ")+key);
    return value.object.at(key);
}
bool validFingerprint(const V& value) {
    return value.kind==V::String&&value.string.size()==64&&value.string.find_first_not_of("0123456789abcdef")==std::string::npos;
}
V identities(const V& features) {
    auto result = V::arr(); std::set<std::string> seen;
    for (const auto& row:features.array) {
        auto identity = normalizeWebTerritorialStoredIdentity(row); const auto id = field(identity,"id").string;
        require(seen.insert(id).second,"PL-SCHEMA-FIELD","Duplicate territorial identity: "+id); result.array.push_back(std::move(identity));
    }
    return result;
}
std::string decodeAssetBytes(const WebStorageAssetSource& source) {
    constexpr std::uint64_t maxCompressed = 256ull*1024*1024, maxDecoded = 64ull*1024*1024;
    require((source.encoding=="gzip"||source.encoding=="identity")&&source.compressedBytes>0&&source.compressedBytes<=maxCompressed&&
        source.sourceBytes.size()==source.compressedBytes&&source.decodedBytes>0&&source.decodedBytes<=maxDecoded,
        "PL-SCHEMA-BASE","Stored source sizes or encoding are invalid.");
    require(validFingerprint(V::str(source.fingerprint)),"PL-SCHEMA-BASE","Stored source fingerprint is invalid.");
    require(source.encoding!="identity"||source.compressedBytes==source.decodedBytes,
        "PL-SCHEMA-BASE","Identity source byte counts must match.");
    std::string stored(reinterpret_cast<const char*>(source.sourceBytes.data()), source.sourceBytes.size());
    require(sha256Bytes(stored)==source.fingerprint,"PL-SCHEMA-BASE","Stored source bytes do not match the fingerprint.");
    if (source.encoding=="identity")return stored;
    std::string output(std::size_t(source.decodedBytes)+1,'\0'); z_stream stream{};
    stream.next_in = const_cast<Bytef*>(reinterpret_cast<const Bytef*>(source.sourceBytes.data())); stream.avail_in = uInt(source.sourceBytes.size());
    stream.next_out = reinterpret_cast<Bytef*>(output.data()); stream.avail_out = uInt(output.size());
    require(inflateInit2(&stream, MAX_WBITS+16)==Z_OK,"PL-SCHEMA-BASE","Cannot initialize gzip decoder.");
    bool valid = false;
    for (; ;) {
        const auto status = inflate(&stream, Z_FINISH);
        if (status!=Z_STREAM_END)break;
        if (!stream.avail_in) {valid = output.size()-stream.avail_out==source.decodedBytes; break;}
        // gzip is a sequence of members. Each member must consume input and
        // validate its own CRC; the total decoded bytes stay strictly bounded.
        auto* nextIn = stream.next_in; auto* nextOut = stream.next_out; const auto inputLeft = stream.avail_in, outputLeft = stream.avail_out;
        if (!outputLeft||inflateReset2(&stream, MAX_WBITS+16)!=Z_OK)break;
        stream.next_in = nextIn; stream.next_out = nextOut; stream.avail_in = inputLeft; stream.avail_out = outputLeft;
    }
    inflateEnd(&stream); require(valid,"PL-SCHEMA-BASE","Gzip source is corrupt or its decoded size is incorrect.");
    output.resize(std::size_t(source.decodedBytes)); return output;
}
// PLT1 stores length-delimited timeline fields. Strings remain UTF-8 and
// opaque property/rendering values still pass through the canonical codec.
struct TimelineReader {
    const std::string& bytes;
    std::size_t offset=4;
    std::uint32_t number() {
        require(bytes.size()-offset>=4,"PL-SCHEMA-BASE","Truncated timeline word.");
        std::uint32_t result=0;
        for(unsigned i=0;i<32;i+=8)result|=std::uint32_t(static_cast<unsigned char>(bytes[offset++]))<<i;
        return result;
    }
    std::string text() {
        const auto size=number();
        require(size<=bytes.size()-offset,"PL-SCHEMA-BASE","Truncated timeline field.");
        const auto start=offset;offset+=size;
        return bytes.substr(start,size);
    }
    std::optional<std::string> date() {
        auto value=text();
        if(value.empty())return {};
        return value;
    }
    template<class Rows,class Read> void rows(Rows& out,Read read) {
        const auto count=number();
        require(count<=(bytes.size()-offset)/20,"PL-SCHEMA-BASE","Invalid timeline count.");
        for(std::uint32_t i=0;i<count;++i){
            typename Rows::value_type row;
            row.id=text();row.objectRef={text(),text()};row.validity={date(),date()};
            read(row);out.push_back(std::move(row));
        }
    }
    TimelineRecords read() {
        TimelineRecords result;
        result.schemaVersion=number();
        rows(result.lifetimes,[](auto&){});
        rows(result.geometryBindings,[&](auto& row){row.geometryRef={text(),number()};row.rendering=text();});
        rows(result.parentRelations,[&](auto& row){row.parentId=text();row.coverageMode=text();});
        rows(result.propertyBindings,[&](auto& row){row.property=text();row.value=text();});
        return result;
    }
};
V normalizedFullRoot(V root) {
    const auto& input = field(root,"territorialEntities"); require(input.kind==V::Array,"PL-SCHEMA-FIELD","Territorial identities must be an array.");
    root.object["territorialEntities"] = identities(input); return root;
}
}
ProjectDocument decodeWebStorage(const std::string& bytes,const PlatformPorts& ports) {
    return decodeWebValue(normalizedFullRoot(codecjson::parse(bytes, ports.parsedTextPolicy)), ports);
}
VerifiedWorldSource admitWebStorageAssetBaseline(const ProjectSnapshot& current, const WebStorageAssetSource& input, const PlatformPorts& ports, bool requireGeometry) {
    require(bool(ports.validateFlagDataUrl),"CODEC_PLATFORM_REQUIRED","A flag validator is required.");
    require(!input.baseDataset.empty(),"PL-SCHEMA-BASE","Stored source dataset is invalid.");
    const auto month = parseTemporal(input.sourceMonth); require(month.precision=="month"&&month.canonical==input.sourceMonth,"PL-SCHEMA-BASE","Stored source month is invalid.");
    auto decoded = decodeAssetBytes(input);
    std::optional<TimelineRecords> packed;
    V root;
    if (decoded.compare(0,4,"PLT1")==0) {
        TimelineReader reader{decoded};
        packed=reader.read();
        root=normalizedFullRoot(codecjson::parse(decoded.substr(reader.offset),ports.parsedTextPolicy));
        require(!root.object.count("timelineRecords"),"PL-SCHEMA-BASE","Duplicate timeline input.");
    } else root=normalizedFullRoot(codecjson::parse(decoded,ports.parsedTextPolicy));
    decoded.clear();
    auto document = decodeBuiltinSourceValue(root, ports, packed?&*packed:nullptr);
    root = V{};
    GeometryStore archive;
    for (const auto& [ref, resource]:document.geometries.resources())archive.declareResource(ref, resource);
    for (const auto& [ref, shape]:document.geometries.versions()) {
        const auto existing = current.document().geometries.get(ref);
        if (existing&&sameGeometryValue(*existing, *shape))archive.retainFrom(current.document().geometries, ref, ref);
        else archive.retainFrom(document.geometries, ref, ref);
    }
    document.geometries = std::move(archive);
    auto source = std::make_shared<Project>(!requireGeometry);
    source->replace(std::move(document));
    if (requireGeometry)
        source->document().geometries.requireReady(source->resolveWorldShared(input.sourceMonth)->requiredGeometries());
    return {input.fingerprint, input.sourceMonth, std::move(source)};
}
}
