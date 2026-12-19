#include <pandolab/webtext.h>
#include <string_view>
#include <charconv>
#include <cmath>

namespace pandolab {
std::string trimWebText(const std::string& input) {
    // ECMAScript String.trim whitespace, not locale-dependent isspace.
    static const std::string_view whitespace[]={"\t","\n","\v","\f","\r"," ","\xc2\xa0","\xe1\x9a\x80",
      "\xe2\x80\x80","\xe2\x80\x81","\xe2\x80\x82","\xe2\x80\x83","\xe2\x80\x84","\xe2\x80\x85",
      "\xe2\x80\x86","\xe2\x80\x87","\xe2\x80\x88","\xe2\x80\x89","\xe2\x80\x8a","\xe2\x80\xa8",
      "\xe2\x80\xa9","\xe2\x80\xaf","\xe2\x81\x9f","\xe3\x80\x80","\xef\xbb\xbf"};
    std::string_view value(input); bool changed=true;
    while(changed && !value.empty()) { changed=false; for(auto s:whitespace) {
      if(value.size()>=s.size() && value.substr(0,s.size())==s) {value.remove_prefix(s.size());changed=true;break;}
    }}
    changed=true;
    while(changed && !value.empty()) { changed=false; for(auto s:whitespace) {
      if(value.size()>=s.size() && value.substr(value.size()-s.size())==s) {value.remove_suffix(s.size());changed=true;break;}
    }}
    return std::string(value);
}
namespace {
using V = codecjson::Value;
std::string stringValue(const V& value) {
    if (value.kind==V::Null)return "";
    if (value.kind==V::String)return value.string;
    if (value.kind==V::Bool)return value.raw=="true"?"true":"false";
    if (value.kind==V::Object)return "[object Object]";
    if (value.kind==V::Array) {
        std::string result;
        for (std::size_t i = 0; i<value.array.size(); ++i) {if (i)result+=','; result+=stringValue(value.array[i]);}
        return result;
    }
    const auto number = codecjson::finiteNumber(value);
    if (number==0)return "0";
    // Scientific shortest-significand formatting avoids the default overload's
    // exact fixed integer spelling (1000000000000000128). ECMAScript selects
    // 1000000000000000100 before applying its fixed/exponent display window.
    char buffer[64]; const auto converted = std::to_chars(buffer, buffer+sizeof buffer, number, std::chars_format::scientific);
    if (converted.ec!=std::errc{})throw TimelineError("CORE_COMMAND_PAYLOAD","Cannot interpret number.");
    std::string text(buffer, converted.ptr), sign;
    if (text.front()=='-') {sign = "-"; text.erase(text.begin());}
    auto exponent = text.find_first_of("eE"); int power = 0;
    if (exponent!=std::string::npos) {power = std::stoi(text.substr(exponent+1)); text.resize(exponent);}
    const auto dot = text.find('.'); const auto decimal = dot==std::string::npos?int(text.size()):int(dot);
    if (dot!=std::string::npos)text.erase(dot, 1);
    int position = decimal+power;
    while (text.size()>1&&text.front()=='0') {text.erase(text.begin()); --position;}
    while (text.size()>1&&text.back()=='0')text.pop_back();
    if (position>0&&position<=21) {
        if (position>=int(text.size()))text.append(std::size_t(position)-text.size(),'0');
        else text.insert(std::size_t(position),".");
        return sign+text;
    }
    if (position<=0&&position>-6)return sign+"0."+std::string(std::size_t(-position),'0')+text;
    if (text.size()>1)text.insert(1,".");
    const auto scientific = position-1;
    return sign+text+"e"+(scientific>=0?"+":"")+std::to_string(scientific);
}
}
std::string webValueString(const V& value) {return stringValue(value);}
}
